'use strict';

// Asks Brightspace how the copies of accepted deployments ended, and records the answer per replica.
// A deployment does not tell the numbers of its copies. The copy logs do, and with that number
// Brightspace gives the status. The log messages are in the reader's language, so they decide nothing:
// they are only kept for the report.
// It only reads: a deployment is never sent again from here.

const {deploymentDiagnostics}=require('./diagnostics');
const {atLeast}=require('../../api/client');
const {targetStatus}=require('./outcomes');
const {id}=require('../../shared/id');
const {pool}=require('../../shared/pool');
const {COPIED}=require('./copy-check-store');

const BATCH=10;
const BATCHES_PER_TURN=20; // then another job's check gets a turn
const MAX_PAGES=20; // of 100 messages; a copy writes about 50, plus one per overwritten file

// What Brightspace answers about a copy. Every state but COMPLETE is saved and shown under its own name.
const STATES=['PENDING','PROCESSING','COMPLETE','COMPLETE_WITH_ERRORS','FAILED','CANCELLED'];

// loadJob(id, owner) returns the deployment job with its tasks.
function createCopyMonitor({store,loadJob,api,leRoot,now=Date.now}){
 const supported=atLeast(new URL(leRoot).pathname.split('/').at(-1),'1.97'); // the first version that tells COMPLETE_WITH_ERRORS apart
 // Every log message for these courses. complete is false when there are more pages than we read.
 async function readLogs(url){
  const logs=[];
  for(let page=1;;page++){
   const response=await api.read(url.href);
   if(!Array.isArray(response?.Objects)||response.Objects.some(log=>log?.CopyCourseJobId==null||typeof log.Message!=='string'))throw Error('shape');
   logs.push(...response.Objects);
   if(!response.Next)return {logs,complete:true};
   if(page>=MAX_PAGES)return {logs,complete:false};
   url=new URL(response.Next,url);
  }
 }
 // The number of a copy is also the token of its status: tried on a real site on 2026-12-23. Another
 // course's number is answered with 404.
 async function readState(replicaId,copyId){
  const state=(await api.read(`${leRoot}/import/${id(replicaId)}/copy/${id(copyId)}`))?.Status;
  if(!STATES.includes(state))throw Error('shape');
  return state;
 }
 async function checkReplica(job,task,target){
  const result={checkedAt:now(),status:'Awaiting copy logs',details:''};let found=false;
  try{
   if(!supported)throw Error('version');
   if(!task.submittedAt){result.status='Unable to match copy logs';result.details='This older job has no saved submission timestamp.';}
   else {
    const end=await store.nextSubmission(job.id,task.sourceId,target.orgUnitId,task.submittedAt);
    const url=new URL(leRoot+'/ccb/logs');url.searchParams.set('sourceOrgUnitId',task.sourceId);url.searchParams.set('destinationOrgUnitId',target.orgUnitId);url.searchParams.set('startDate',new Date(task.submittedAt).toISOString());url.searchParams.set('pageSize','100');if(end)url.searchParams.set('endDate',new Date(end).toISOString());
    const {logs,complete}=await readLogs(url);
    const ids=new Set(logs.map(log=>String(log.CopyCourseJobId))),clear=complete&&ids.size<=1;
    result.status=!clear?'Unable to match copy logs':'Awaiting copy logs';
    result.details=logs.slice(0,10).map(log=>`Copy job ${log.CopyCourseJobId}: ${deploymentDiagnostics({data:{Message:log.Message}}).responseDetails||'Message unavailable'}`).join(' | ').slice(0,4000);
    if(!clear)result.details='Multiple copy jobs or additional log pages found. The deployment cannot be matched conclusively. '+result.details;
    if(clear&&logs.length){
     found=true;
     const state=await readState(target.orgUnitId,logs[0].CopyCourseJobId);
     result.status=state==='COMPLETE'?COPIED:state;
    }
    if(end&&!logs.length){result.status='Unable to confirm';result.details='A newer deployment was submitted for this replica; no matching earlier logs were found.';}
   }
  }catch(error){
   if(error.persistenceFailure)throw error;
   const status=error.status??error.response?.status;
   if(status!==404||found){result.status='Monitoring unavailable';result.details=!supported?'The copy check requires LE 1.97 or later.':status===403?'The Service User needs permission to view course-copy logs.':status?`Copy log lookup returned HTTP ${status}.`:'Copy log lookup failed or returned an unexpected response.';}
  }
  return result;
 }
 // Runs one turn. True when there was something to check.
 return {async tick(){
  const check=await store.claim();if(!check)return false;
  const job=await loadJob(check.jobId,check.owner);if(!job)return false;
  const byReplica=new Map(job.tasks.flatMap(task=>task.targets.filter(target=>['submitted','uncertain'].includes(targetStatus(task,target))).map(target=>[String(target.orgUnitId),{task,target}])));
  let processed=check.processed;
  for(let turn=1;processed<check.total;turn++){
   const batch=check.targetIds.slice(processed,processed+BATCH),results={};
   await pool(batch,8,async id=>{const found=byReplica.get(id);if(found)results[id]=await checkReplica(job,found.task,found.target);});
   processed+=batch.length;
   const release=turn>=BATCHES_PER_TURN;
   if(!await store.save(check,results,processed,{release})){await store.putBack(check);break;}
   if(release)break;
  }
  return true;
 }};
}
module.exports={createCopyMonitor};
