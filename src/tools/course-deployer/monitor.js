'use strict';

// Reads the Brightspace copy logs of accepted deployments and records what they show per replica.
// It only reads: a deployment is never sent again from here.

const {deploymentDiagnostics}=require('./diagnostics');
const {atLeast}=require('../../api/client');
const {targetStatus}=require('./outcomes');
const {pool}=require('../../shared/pool');
const {COPIED}=require('./copy-check-store');

const BATCH=10;
const BATCHES_PER_TURN=20; // then another job's check gets a turn
const MAX_PAGES=20; // of 100 messages; a copy writes about 50, plus one per overwritten file

// Brightspace writes the logs in a language, not in codes. These are its messages for a finished full
// copy, as seen on a real site. The message of a single component, or of other courses, never counts.
const FULL_COPY=[
 /^All data copied successfully from orgUnitId:\s*(\d+) to orgUnitId:\s*(\d+)\.?$/iu,
 /^Todos os dados copiados com êxito do orgUnitId:\s*(\d+) para o orgUnitId:\s*(\d+)\.?$/iu,
];
function isFullCopy(message,sourceId,replicaId){
 return FULL_COPY.some(pattern=>{const match=message.trim().match(pattern);return match&&match[1]===String(sourceId)&&match[2]===String(replicaId);});
}

// loadJob(id, owner) returns the deployment job with its tasks.
function createCopyMonitor({store,loadJob,api,leRoot,now=Date.now}){
 const supported=atLeast(new URL(leRoot).pathname.split('/').at(-1),'1.91');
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
 async function checkReplica(job,task,target){
  const result={checkedAt:now(),status:'Awaiting copy logs',details:''};
  try{
   if(!supported)throw Error('version');
   if(!task.submittedAt){result.status='Unable to match copy logs';result.details='This older job has no saved submission timestamp.';}
   else {
    const end=await store.nextSubmission(job.id,task.sourceId,target.orgUnitId,task.submittedAt);
    const url=new URL(leRoot+'/ccb/logs');url.searchParams.set('sourceOrgUnitId',task.sourceId);url.searchParams.set('destinationOrgUnitId',target.orgUnitId);url.searchParams.set('startDate',new Date(task.submittedAt).toISOString());url.searchParams.set('pageSize','100');if(end)url.searchParams.set('endDate',new Date(end).toISOString());
    const {logs,complete}=await readLogs(url);
    const ids=new Set(logs.map(log=>String(log.CopyCourseJobId))),clear=complete&&ids.size<=1;
    result.status=!clear?'Unable to match copy logs':logs.some(log=>isFullCopy(log.Message,task.sourceId,target.orgUnitId))?COPIED:logs.length?'Copy logs available — completion unconfirmed':'Awaiting copy logs';
    result.details=logs.slice(0,10).map(log=>`Copy job ${log.CopyCourseJobId}: ${deploymentDiagnostics({data:{Message:log.Message}}).responseDetails||'Message unavailable'}`).join(' | ').slice(0,4000);
    if(!clear)result.details='Multiple copy jobs or additional log pages found. The deployment cannot be matched conclusively. '+result.details;
    if(end&&!logs.length){result.status='Unable to confirm';result.details='A newer deployment was submitted for this replica; no matching earlier logs were found.';}
   }
  }catch(error){
   if(error.persistenceFailure)throw error;
   const status=error.status??error.response?.status;
   if(status!==404){result.status='Monitoring unavailable';result.details=!supported?'Copy logs require LE 1.91 or later.':status===403?'The Service User needs permission to view course-copy logs.':status?`Copy log lookup returned HTTP ${status}.`:'Copy log lookup failed or returned an unexpected response.';}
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
