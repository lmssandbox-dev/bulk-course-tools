'use strict';
const {parse}=require('csv-parse/sync');
const {pool}=require('../../shared/pool');
const {copiesToAsk}=require('../../jobs/auto-check');
const COMPONENTS='AttendanceRegisters Awards Checklists Competencies CompletionTracking Content CourseAppearance CourseFiles Discussions DisplaySettings Dropbox Faq Forms Glossary Grades GradesSettings Groups Homepages IntelligentAgents LearningOutcomes Links LtiLink LtiTP Navbars News QuestionLibrary Quizzes ReleaseConditions Rubrics S3Model Schedule SelfAssessments Surveys ToolNames Widgets'.split(' ');
const HEADERS=['OriginOrgUnitCode','DestinationOrgUnitCode'];
const invalid=message=>Object.assign(Error(message),{code:'INVALID_CSV'});
const terminalCopy=new Set(['COMPLETE','COMPLETE_WITH_ERRORS','FAILED','CANCELLED']);
function selection(mode,values){
 if(mode==='all')return null;
 const selected=Array.isArray(values)?values:values?[values]:[];
 if(mode!=='selected'||!selected.length||selected.some(v=>!COMPONENTS.includes(v)))throw invalid('Select at least one valid component, or choose Copy all components.');
 return [...new Set(selected)];
}
function parseCopyCsv(text){
 if(typeof text!=='string'||Buffer.byteLength(text)>5*1024*1024)throw invalid('Use a UTF-8 CSV of at most 5 MB.');
 let records;try{records=parse(text,{bom:true,trim:true,skip_empty_lines:true});}catch{throw invalid('Malformed CSV.');}
 const header=records.shift();
 if(header?.length!==HEADERS.length||!HEADERS.every(h=>header.includes(h)))throw invalid(`Headers must be ${HEADERS.join(',')}.`);
 if(!records.length||records.length>10000)throw invalid('Provide between 1 and 10,000 mappings.');
 return records.map((record,i)=>{
  const row={row:i+2,originCode:record[header.indexOf('OriginOrgUnitCode')],destinationCode:record[header.indexOf('DestinationOrgUnitCode')],status:'pending'};
  if(!row.originCode||!row.destinationCode){row.status='invalid';row.message='Provide the code of both the origin and the destination.';}
  return row;
 });
}
// Copies per state. While a job runs, an uncertain result that was just recorded is a request on its way.
function summarize(job){
 const s={submitted:0,inProgress:0,failed:0,uncertain:0,notAttempted:0,complete:0,total:job.tasks.length};
 for(const {result} of job.tasks){
  if(!result)continue;
  if(result.jobToken){s.submitted++;if(result.status==='COMPLETE')s.complete++;}
  else if(result.submissionIntent&&job.status==='running')s.inProgress++;
  else if(result.status in s)s[result.status]++;
 }
 job.copySummary=s;
}
function createCopyJobs({client,courseCodes,now=Date.now}){
 function finish(job){
  job.status=job.tasks.length&&job.tasks.every(t=>t.result?.status==='COMPLETE')?'copiesConcluded':job.tasks.some(t=>t.result?.jobToken&&!terminalCopy.has(t.result.status))?'copiesInProcess':'copyNeedsAttention';
 }
 return {timers:['copyStep2','copyStep3','copyCheck'],summarize,
  create:({csv,copyMode,components})=>({components:selection(copyMode,components),rows:parseCopyCsv(csv)}),
  interrupt(job){
   if(job.operation==='check'){finish(job);return;} // a check only reads
   job.status='interrupted';job.message='Processing was interrupted. Accepted copies can still be checked. A copy with an unclear outcome is never sent again.';
  },
  async plan(job,ctx){
   const startedAt=now(),destinations=new Map(),pending=job.rows.filter(row=>row.status==='pending');
   job.copyStep2ElapsedMs=Number(job.copyStep2ElapsedMs)||0;job.copyStep2StartedAt=startedAt;
   const courses=await courseCodes.find(job,'copyStep2',pending.flatMap(row=>[row.originCode,row.destinationCode]),ctx);
   for(const row of pending)try{
    for(const side of ['origin','destination']){const course=courses.one(row[side+'Code']);row[side+'Id']=course.Identifier;row[side+'Name']=course.Name;}
    if(row.originId===row.destinationId)throw Error('Origin and destination must differ.');
    const previous=destinations.get(row.destinationId);
    if(previous?.originId===row.originId){row.status='duplicate';row.message='Duplicate mapping; copied once.';continue;}
    if(previous){previous.status='invalid';previous.message='Each destination must have only one origin per job.';throw Error(previous.message);}
    destinations.set(row.destinationId,row);row.status='valid';
    job.tasks.push({row:row.row,originId:row.originId,destinationId:row.destinationId});
   }catch(error){row.status='invalid';row.message=error.message;}
   // Avoid order-dependent chains where a destination is also another mapping's origin.
   const origins=new Set(job.tasks.map(t=>t.originId)),destinationIds=new Set(job.tasks.map(t=>t.destinationId));
   for(const row of job.rows)if(row.status==='valid'&&(origins.has(row.destinationId)||destinationIds.has(row.originId))){row.status='invalid';row.message='A destination cannot also be an origin in the same job.';}
   const eligibleRows=new Set(job.rows.filter(r=>r.status==='valid').map(r=>r.row));
   job.tasks=job.tasks.filter(t=>eligibleRows.has(t.row));
   job.status=!job.tasks.length?'failed':'ready';job.expiresAt=now()+30*60*1000;
   job.copyStep2ElapsedMs=(Number(job.copyStep2ElapsedMs)||0)+Math.max(0,now()-startedAt);job.copyStep2StartedAt=null;
  },
  async execute(job,{save,renew,isCancelled}){
   if(job.operation==='check'){
    const eligible=copiesToAsk(job,job.tasks.filter(task=>task.result?.jobToken&&!terminalCopy.has(task.result.status)),task=>task.result.askedAt),chosen=new Set(eligible);
    const startedAt=now();job.copyCheckElapsedMs=0;job.copyCheckStartedAt=startedAt;job.copyCheckProgressAt=startedAt;
    job.copyCheckProgress={processed:0,total:eligible.length,completed:0,stillProcessing:0,needsReview:0};
    await pool(job.tasks,8,async(task,index)=>{
     const result=task.result;if(!chosen.has(task))return;
     await renew();result.askedAt=now();
     try{result.status=await client.check(task.destinationId,result.jobToken);delete result.message;result.checkedAt=now();}
     catch(error){if(error.persistenceFailure)throw error;result.message='Status check unavailable. Saved results retained; try checking again.';}
     job.copyCheckProgress.processed++;
     if(result.message==='Status check unavailable. Saved results retained; try checking again.'||['COMPLETE_WITH_ERRORS','FAILED','CANCELLED'].includes(result.status))job.copyCheckProgress.needsReview++;
     else if(result.status==='COMPLETE')job.copyCheckProgress.completed++;
     else if(['PENDING','PROCESSING'].includes(result.status))job.copyCheckProgress.stillProcessing++;
     job.copyCheckProgressAt=now();
     await save(job,{tasks:[index]});
    });
    finish(job);job.copyCheckElapsedMs=Math.max(0,now()-startedAt);job.copyCheckStartedAt=null;return;
   }
   let stop=false;
   const startedAt=now();job.copyStep3ElapsedMs=Number(job.copyStep3ElapsedMs)||0;job.copyStep3StartedAt=startedAt;job.copyStep3ProgressAt=startedAt;
   await pool(job.tasks,8,async(task,index)=>{
    if(task.result)return;
    if(await isCancelled()){task.result={status:'notAttempted',message:'Not started because the job was cancelled.'};return;} // nothing was sent: the last save stores it
    if(stop){task.result={status:'notAttempted',message:'Stopped after an authentication, transport, or server failure.'};return;}
    // A durable checkpoint precedes each POST. A restart never repeats an in-flight copy.
    await renew();task.result={status:'uncertain',submissionIntent:true,message:'Submission outcome unconfirmed. Inspect Brightspace before creating another copy.'};await save(job,{tasks:[index]});
    const result=await client.copy(task.originId,task.destinationId,job.components,renew);
    task.result=result;stop ||= result.status==='uncertain'||Boolean(result.systemic);
    if(result.status!=='notAttempted')job.copyStep3ProgressAt=now();
    await save(job,{tasks:[index]});
   });
   finish(job);
   if(await isCancelled(true)){
    // Accepted copies go on in Brightspace, so their status can still be checked.
    job.cancelRequestedAt??=now();if(job.status!=='copiesInProcess')job.status='cancelled';
    job.message='Job cancelled. No further copies were started. Copies that Brightspace already accepted continue.';
   }
   job.copyStep3ElapsedMs=(Number(job.copyStep3ElapsedMs)||0)+Math.max(0,now()-startedAt);job.copyStep3StartedAt=null;
  }
 };
}
module.exports={COMPONENTS,HEADERS,selection,parseCopyCsv,createCopyJobs,terminalCopy};
