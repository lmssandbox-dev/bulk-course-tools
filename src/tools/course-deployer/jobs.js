'use strict';
const {parse}=require('csv-parse/sync');
const {pool}=require('../../shared/pool');
const {canActivateTarget,targetStatus}=require('./outcomes');
const {countReplicas,countSteps}=require('./progress');
const HEADERS=['SourceOrgUnitCode','ReplicaOrgUnitCode'];
const invalid=message=>Object.assign(new Error(message),{code:'INVALID_CSV'});
function parseDeploymentCsv(text){
 if(typeof text!=='string'||Buffer.byteLength(text)>5*1024*1024)throw invalid('Use a UTF-8 CSV of at most 5 MB.');
 let records;try{records=parse(text,{bom:true,trim:true,info:true,relax_column_count:true});}catch{throw invalid('Malformed CSV.');}
 const header=records.shift()?.record;
 if(header?.length!==HEADERS.length||!HEADERS.every(name=>header.includes(name)))throw invalid(`Headers must be ${HEADERS.join(',')}.`);
 if(records.length>10000)throw invalid('At most 10,000 mappings are supported.');
 const rows=records.map(({record,info})=>{
  const row={row:info.lines,status:'pending'};
  if(record.every(x=>!x.trim()))return {...row,status:'ignored',message:'Blank row ignored.'};
  row.sourceCode=record[header.indexOf('SourceOrgUnitCode')]||'';row.targetCode=record[header.indexOf('ReplicaOrgUnitCode')]||'';
  if(record.length!==header.length||!row.sourceCode||!row.targetCode||row.sourceCode===row.targetCode)return {...row,status:'invalid',message:'Provide the code of the source and of the replica. They must differ.'};
  return row;
 });
 if(!rows.some(r=>r.status!=='ignored'))throw invalid('CSV contains no mappings.');
 return rows;
}
const REPLICAS_AT_ONCE=8;
const CANCELLED='Cancellation completed. Saved deployment and activation outcomes are retained; unstarted replicas were not attempted. Accepted Brightspace copies may continue asynchronously.';
function createDeploymentJobs({client,enabled,courseCodes,now=Date.now}){
 return {
  timers:['deploymentStep2','deploymentStep3'],
  summarize(job){job.deploymentSummary=countReplicas(job.tasks);job.deploymentSteps=countSteps(job.tasks);},
  create:({csv})=>({rows:parseDeploymentCsv(csv)}),
  interrupt(job){
   if(job.operation==='activate'){
    for(const task of job.tasks)for(const target of task.targets)if(target.activation?.status==='running')target.activation={status:'failed',writeAttempted:target.activation.writeAttempted,error:{message:'Activation interrupted. Recheck active state before retrying.'}};
    job.status='activationWithErrors';job.message='Activation was interrupted; deployment results are retained. Retry the activation to finish.';return;
   }
   for(const task of job.tasks){
    if(task.result?.status==='running')task.result={status:'uncertain',writeAttempted:true,error:{category:'UNCERTAIN_OUTCOME',message:'Deployment outcome is unknown. Check Brightspace before retrying.'}};
    else if(!task.result&&!job.cancelRequestedAt)task.result={status:'skipped',writeAttempted:false,error:{message:'Not executed before interruption.'}};
   }
   job.status='interrupted';job.message='Deployment processing was interrupted. Check Brightspace before any new submission; saved acceptance IDs remain available.';
   if(job.cancelRequestedAt){job.status='cancelled';job.message=CANCELLED;}
  },
  cancelled(job){job.message=CANCELLED;},
  async plan(job,ctx){
   const startedAt=now(),pending=job.rows.filter(row=>row.status==='pending');
   job.deploymentStep2ElapsedMs=Number(job.deploymentStep2ElapsedMs)||0;job.deploymentStep2StartedAt=startedAt;
   const courses=await courseCodes.find(job,'deploymentStep2',pending.flatMap(row=>[row.sourceCode,row.targetCode]),ctx);
   for(const row of pending)try{
    for(const side of ['source','target']){const course=courses.one(row[side+'Code']);row[side+'Id']=course.Identifier;row[side+'Name']=course.Name;}
    row.status='valid';
   }catch(error){row.status='invalid';row.message=error.message;}
   const targets=new Map(),batches=new Map();
   for(const row of job.rows){
    if(row.status!=='valid')continue;
    const previous=targets.get(row.targetId);
    if(previous){
     if(previous.sourceId===row.sourceId){row.status='duplicate';row.message=`Duplicate of row ${previous.row}; deployed once.`;}
     else {previous.status=row.status='invalid';previous.message=row.message='Replica is assigned to different sources.';}
     continue;
    }
    targets.set(row.targetId,row);
    let task=batches.get(row.sourceId);
    if(!task||task.targets.length>=100){task={sourceId:row.sourceId,sourceCode:row.sourceCode,sourceName:row.sourceName,targets:[],preview:{status:'ready'}};batches.set(row.sourceId,task);job.tasks.push(task);}
    task.targets.push({orgUnitId:row.targetId,name:row.targetName,code:row.targetCode});
   }
   const resolvedSources=new Set(job.rows.filter(r=>r.status==='valid').map(r=>r.sourceId)),resolvedTargets=new Set(job.rows.filter(r=>r.status==='valid').map(r=>r.targetId));
   for(const row of job.rows)if(row.status==='valid'&&(resolvedSources.has(row.targetId)||resolvedTargets.has(row.sourceId))){row.status='invalid';row.message='A source in this file cannot also be a deployment target.';}
   const eligible=new Set(job.rows.filter(r=>r.status==='valid').map(r=>`${r.sourceId}:${r.targetId}`));
   for(const task of job.tasks)task.targets=task.targets.filter(t=>eligible.has(`${task.sourceId}:${t.orgUnitId}`));
   job.tasks=job.tasks.filter(t=>t.targets.length);
   job.status=!job.tasks.length?'failed':'ready';job.expiresAt=now()+30*60*1000;
   job.deploymentStep2ProgressAt=now();job.deploymentStep2ElapsedMs=(Number(job.deploymentStep2ElapsedMs)||0)+Math.max(0,now()-startedAt);job.deploymentStep2StartedAt=null;
  },
  async activate(job,{save,renew}){
   if(!enabled()){job.status='activationWithErrors';job.message='Required deployment/course update scopes are unavailable.';return;}
   for(const [index,task] of job.tasks.entries()){
    const checkpoint=()=>save(job,{tasks:[index]});
    await pool(task.targets.filter(r=>canActivateTarget(task,r)&&!['updated','unchanged'].includes(r.activation?.status)),REPLICAS_AT_ONCE,async target=>{
     target.activation={status:'running',writeAttempted:false};await checkpoint();
     target.activation=await client.setActive(target.orgUnitId,true,async()=>{await renew();target.activation.writeAttempted=true;await checkpoint();});
     await checkpoint();
    });
   }
   job.status=job.tasks.every(t=>t.targets.every(r=>canActivateTarget(t,r)&&['updated','unchanged'].includes(r.activation?.status)))?'activated':'activationWithErrors';
   job.message=job.status==='activated'?'All replicas verified active. Copy completion was confirmed manually by the user.':'Some replicas were excluded from activation or could not be verified active. Inspect the per-replica results; eligible activation can be retried without deploying again.';
  },
  async execute(job,context){
   if(job.operation==='activate')return this.activate(job,context);
   const {save,renew,isCancelled}=context;
   if(!enabled()){job.status='failed';job.message='Configure manageCourses:deploy:manage and orgunits:course:update before deploying.';return;}
   job.automaticReactivation=true;
   const startedAt=now();job.deploymentStep3ElapsedMs=Number(job.deploymentStep3ElapsedMs)||0;job.deploymentStep3StartedAt=startedAt;job.deploymentStep3ProgressAt=startedAt;
   const cancellationRequested=isCancelled;
   let halted=false,serviceFailures=0;
   const recordFailure=error=>{
    const status=error?.httpStatus??error?.status??error?.response?.status;
    const service=status==null||status===403||status>=500;
    serviceFailures=service?serviceFailures+1:0;
    if(status===401||status===429||serviceFailures>=3)halted=true;
   };
   const notSent=(task,message)=>({status:'failed',writeAttempted:false,error:{message},targets:task.targets.map(t=>({orgUnitId:t.orgUnitId,status:'notAttempted'}))});
   const groups=new Map();
   job.tasks.forEach((task,index)=>{const group=groups.get(task.sourceId)||[];group.push({task,index});groups.set(task.sourceId,group);});
   async function submit(task,index){
    const checkpoint=()=>save(job,{tasks:[index]});
    if(task.result)return;
    // A batch is considered started once this check passes. Once started, finish
    // deactivation, deployment submission, and eligible reactivation as usual.
    if(await cancellationRequested())return;
    if(halted){task.result={...notSent(task,'Not attempted because processing stopped after a system-wide problem.'),status:'skipped'};job.deploymentStep3ProgressAt=now();await checkpoint();return;}
    let preparationFailed=false;
    // Brightspace refuses to deploy to an active course, so the whole batch is verified inactive first.
    // After a failure no other replica is started, and the batch counts as one failure.
    await pool(task.targets,REPLICAS_AT_ONCE,async target=>{
     target.deactivation={status:'running',writeAttempted:false};await checkpoint();
     target.deactivation=await client.setActive(target.orgUnitId,false,async()=>{await renew();target.deactivation.writeAttempted=true;await checkpoint();});
     job.deploymentStep3ProgressAt=now();
     await checkpoint();
     if(!['updated','unchanged'].includes(target.deactivation.status)||target.deactivation.verifiedActive!==false){
      if(!preparationFailed)recordFailure(target.deactivation.error);
      preparationFailed=true;
     }
    },async()=>!preparationFailed);
     if(preparationFailed){task.result=notSent(task,'Batch preparation failed. No deployment was sent. Some replicas may be inactive; inspect preparation results.');job.deploymentStep3ProgressAt=now();await checkpoint();return;}
    {
    task.submittedAt=now();
    task.result={status:'running',writeAttempted:false};await checkpoint();
    task.result=await client.deploy(task.sourceId,task.targets.map(t=>t.orgUnitId),async()=>{await renew();task.result.writeAttempted=true;await checkpoint();});
    job.deploymentStep3ProgressAt=now();await checkpoint();
    }
    // Reactivation follows acceptance, not completion of the asynchronous copy.
    await pool(task.targets.filter(target=>targetStatus(task,target)==='submitted'),REPLICAS_AT_ONCE,async target=>{
     target.activation={status:'running',writeAttempted:false};await checkpoint();
     target.activation=await client.setActive(target.orgUnitId,true,async()=>{await renew();target.activation.writeAttempted=true;await checkpoint();});
     job.deploymentStep3ProgressAt=now();
     await checkpoint();
    });
    if(task.result.status==='submitted')serviceFailures=0;
    else if(task.result.status==='submittedWithErrors')serviceFailures=0;
    else recordFailure(task.result.error);
    // Submission and each activation result were already checkpointed above.
   }
   await pool([...groups.values()],8,async(group,_index,stopped)=>{
    for(const {task,index} of group){if(stopped())return;await submit(task,index);}
   },async()=>!await cancellationRequested());
   const outcomes=job.tasks.flatMap(t=>t.result?.targets||t.targets.map(r=>({orgUnitId:r.orgUnitId,status:t.result?.status==='submitted'?'submitted':t.result?.status==='uncertain'?'uncertain':'notAttempted'})));
   const cancelled=await cancellationRequested(true);
   job.status=cancelled?'cancelled':outcomes.some(r=>r.status==='uncertain')?'outcomeUnknown':outcomes.every(r=>r.status==='submitted')?'submitted':outcomes.some(r=>r.status==='submitted')?'submittedWithErrors':'failed';
   job.reactivationFinishedAt=now();
   if(!cancelled&&outcomes.every(r=>r.status==='submitted'))job.status=job.tasks.every(t=>t.targets.every(r=>['updated','unchanged'].includes(r.activation?.status)))?'activated':'activationWithErrors';
   job.message=cancelled?CANCELLED:(halted?'Processing stopped after an authentication failure, exhausted rate-limit retries, or three consecutive service failures. ':'')+'Submission results are recorded. Accepted replicas were automatically reactivated where possible. Copy completion is separate and is not confirmed by activation. Failed or uncertain deployments are never automatically resubmitted. Download the report for failed and not-attempted replicas, including any left inactive during preparation.';
   job.deploymentStep3ProgressAt=now();job.deploymentStep3ElapsedMs=(Number(job.deploymentStep3ElapsedMs)||0)+Math.max(0,job.deploymentStep3ProgressAt-startedAt);job.deploymentStep3StartedAt=null;
  }
 };
}
module.exports={HEADERS,createDeploymentJobs,parseDeploymentCsv};
