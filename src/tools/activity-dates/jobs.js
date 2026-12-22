'use strict';

// Activity Dates: prepares a preview of every date change, then applies the confirmed preview.

const { parseCourseCsv } = require('./csv');
const { validateDates } = require('./writers');
const { DEFAULT_ZONE, validateZone, localDateToUtc } = require('./time-zone');
const { ACTIVITY_TYPES, validateActivityTypes, validateRules, resolveActivity } = require('./scheduling-rules');
const { pool } = require('../../shared/pool');

const TYPES=ACTIVITY_TYPES;
const MAX_ACTIVITIES=250000;
const DISCOVERY_CHECKPOINT_SIZE=500;
const PROGRESS_PERSIST_MS=5000;
const invalid=(message,code)=>Object.assign(Error(message),{code});
function updateScheduleCoverage(job){
 const coverages=(job.courses||[]).map(course=>course.coverage).filter(Boolean);
 job.scheduleCoverage={discovered:coverages.reduce((n,c)=>n+(Number(c.discovered)||0),0),selected:coverages.reduce((n,c)=>n+(Number(c.selected)||0),0),matched:coverages.reduce((n,c)=>n+(Number(c.matched)||0),0),unmatched:coverages.reduce((n,c)=>n+(Number(c.unmatched)||0),0),conflicts:coverages.reduce((n,c)=>n+(Number(c.conflicts)||0),0),zeroMatchCourses:coverages.filter(c=>Number(c.matched)===0).length,rules:Object.fromEntries((job.rules||[]).map(rule=>[rule.id,coverages.reduce((n,c)=>n+(Number(c.rules?.[rule.id])||0),0)]))};
 return job.scheduleCoverage;
}
function effectiveTaskDates(job,task){
  if((job.scheduleMode||'uniform')==='uniform')return job.dates;
  try{return validateDates(task.dates);}catch{throw Object.assign(Error('Saved rule-based task dates are missing or invalid; no activity update was attempted.'),{code:'INVALID_SAVED_TASK_DATES'});}
}
const selectedTypesFor=job=>Array.isArray(job.activityTypes)&&job.activityTypes.length?job.activityTypes:TYPES;

// Turns the upload form into a job. Local date-times are read in the chosen time zone.
function create({csv,timeZone=DEFAULT_ZONE,scheduleMode='uniform',activityTypes=ACTIVITY_TYPES,rules,start,due,end}){
  timeZone=validateZone(timeZone);
  if(!['uniform','rules'].includes(scheduleMode))throw invalid('Select a supported scheduling mode.','INVALID_SCHEDULING_MODE');
  activityTypes=validateActivityTypes(activityTypes);
  const settings={timeZone,scheduleMode,scheduleVersion:1,activityTypes};
  if(scheduleMode==='uniform'){
    settings.dates=validateDates(Object.fromEntries(Object.entries({start,due,end}).map(([key,value])=>[key,localDateToUtc(value,timeZone)])));
    if(Date.parse(settings.dates.start)>=Date.parse(settings.dates.due))throw invalid('Dates must satisfy Start < Due <= End, including Discussion Topics.','INVALID_DATES');
  }else settings.rules=validateRules(rules,{timeZone,local:true});
  return {...settings,rows:parseCourseCsv(csv)};
}

function createDatesJobs({courses,discovery,writers,writeEnabled,now=Date.now}){
  async function plan(job,{save,saveProgress,check}) {
    const segmentStartedAt=now();
    job.step2ElapsedMs=Number(job.step2ElapsedMs)||0;job.step2StartedAt=segmentStartedAt;job.step2ProgressAt=segmentStartedAt;job.step2CourseProgressAt=segmentStartedAt;
    const resolving=job.rows.some(row=>row.status==='pending');
    job.progress={phase:resolving?'Resolving courses':'Discovering activities',processed:resolving?job.rows.filter(row=>row.status!=='pending').length:job.courses.filter(course=>course.status!=='pending').length,total:resolving?job.rows.length:job.courses.length};
    job.step2SampleAt=segmentStartedAt;job.step2SampleProcessed=job.progress.processed;job.step2SamplePhase=job.progress.phase;job.step2SampleCount=0;
    let lastPersistAt=segmentStartedAt,progressFailure=null,persisting=null;
    const persistProgress=force=>{
      if(persisting||(!force&&now()-lastPersistAt<PROGRESS_PERSIST_MS))return persisting||Promise.resolve();
      const time=now(),phase=job.progress.phase,processed=Number(job.progress.processed)||0,samePhase=phase===job.step2SamplePhase,advanced=processed>job.step2SampleProcessed;
      let rate=samePhase?job.step2RatePerMs||0:0;
      if(samePhase&&advanced&&time>job.step2SampleAt){const observed=(processed-job.step2SampleProcessed)/(time-job.step2SampleAt);rate=rate>0?rate*0.7+observed*0.3:observed;}
      Object.assign(job,{step2ProgressAt:time,...(advanced||!samePhase?{step2CourseProgressAt:time}:{}),step2RatePerMs:rate,step2SampleCount:samePhase?(job.step2SampleCount||0)+(advanced?1:0):0,step2SampleAt:time,step2SampleProcessed:processed,step2SamplePhase:phase});
      lastPersistAt=time;
      const fields=Object.fromEntries(['progress','step2StartedAt','step2ProgressAt','step2CourseProgressAt','step2RatePerMs','step2SampleCount','step2SampleAt','step2SampleProcessed','step2SamplePhase'].map(key=>[key,job[key]]));
      persisting=saveProgress(fields).catch(error=>{progressFailure=error;throw error;}).finally(()=>{persisting=null;});
      return persisting;
    };
    const progressTimer=setInterval(()=>{persistProgress(false).catch(()=>{});},1000);progressTimer.unref?.();
    const checkCancelled=async()=>{if(progressFailure)throw progressFailure;await check();};
    try {
    const resolved=new Map(job.courses.map(c=>[c.orgUnitId,c.row])),resolutionCache=new Map();
    await checkCancelled();
    const codeSession=await courses.prepare?.(job.rows.filter(r=>r.status==='pending'),checkCancelled);
    await checkCancelled();
    const previewed=new Set(job.tasks.map(t=>`${t.orgUnitId}:${t.activity.type}:${t.activity.id}:${t.activity.parentId||''}`));
    let resolvedRows=job.rows.filter(r=>r.status!=='pending').length;
    await pool(job.rows.filter(r=>r.status==='pending'),8,async row=>{
      try {
        const course=await courses.resolve(row,{cache:resolutionCache,resolver:codeSession,check:checkCancelled});
        row.resolvedId=course.orgUnitId;
        if(resolved.has(course.orgUnitId)){row.status='duplicate';row.duplicateOf=resolved.get(course.orgUnitId);row.message='Same resolved course; processed once.';}
        else {
        resolved.set(course.orgUnitId,row.row);row.status='valid';job.courses.push({...course,row:row.row,status:'pending'});}
      } catch(e) {if(e.code==='JOB_CANCELLED'||e.persistenceFailure)throw e;row.status='invalid';row.resolutionCode=['CODE_NOT_FOUND','CODE_NOT_UNIQUE','CODE_STATUS_UNKNOWN','ID_CODE_MISMATCH','LIVE_LOOKUP_FAILED','LIVE_LOOKUP_INCOMPLETE'].includes(e.code)?e.code:null;row.resolutionMessage=row.resolutionCode==='ID_CODE_MISMATCH'?'ID and code identify different org units.':row.resolutionCode==='CODE_NOT_FOUND'?'No live organizational unit matched this exact code.':row.resolutionCode==='CODE_NOT_UNIQUE'?'Multiple live organizational units matched this exact code.':row.resolutionCode==='CODE_STATUS_UNKNOWN'?'Known deleted, recycled, or unresolved lifecycle evidence prevents this code from being used.':row.resolutionCode==='LIVE_LOOKUP_FAILED'?`Brightspace live code verification failed${Number.isInteger(e.status)?` (HTTP ${e.status})`:''}.`:row.resolutionCode==='LIVE_LOOKUP_INCOMPLETE'?'Brightspace live code verification returned incomplete or malformed results.':null;row.message=e.code==='ID_CODE_MISMATCH'?'ID and code identify different org units.':e.status ? `Course unavailable or inaccessible (HTTP ${e.status}).` : 'Course could not be resolved uniquely as an accessible Course Offering or Source Course. Check its identifier and LP API configuration.';}
      job.progress={phase:'Resolving courses',processed:++resolvedRows,total:job.rows.length};
    },async()=>{await checkCancelled();return true;});
    await checkCancelled();
    job.courses.sort((a,b)=>a.row-b.row);
    job.courseTotal=job.courses.length;
    await save(job);
    job.step2SampleAt=now();job.step2SampleProcessed=job.courses.filter(c=>c.status!=='pending').length;job.step2SamplePhase='Discovering activities';job.step2SampleCount=0;job.step2RatePerMs=0;
    let reserved=job.tasks.length, discovered=job.courses.filter(c=>c.status!=='pending').length;
    let discoveredActivities=job.courses.reduce((sum,course)=>sum+(Number(course.coverage?.discovered)||0),0);
    job.progress={phase:'Discovering activities',processed:discovered,total:job.courses.length,activities:discoveredActivities};
    let discoveryCheckpoint=0;
    const discoveryCourses=job.courses.filter(c=>c.status==='pending'),courseIndex=new Map(job.courses.map((course,index)=>[course,index]));
    // Tasks are only ever appended here, so a checkpoint writes the course and the new tasks.
    const checkpoint=course=>save(job,{courses:[courseIndex.get(course)]});
    const savedTasks=Map.groupBy(job.tasks,task=>task.orgUnitId); // from before an interruption
    await pool(discoveryCourses,8,async (course,index,stopped)=>{
      let checkpointFailure;
      const priorCourseTasks=savedTasks.get(course.orgUnitId)||[];
      const priorDiscovered=Number(course.coverage?.discovered)||0;
      const courseCoverage={discovered:0,selected:0,matched:priorCourseTasks.length,unmatched:0,conflicts:0,rules:Object.fromEntries((job.rules||[]).map(rule=>[rule.id,0])),conflictExamples:[]};
      for(const task of priorCourseTasks)if(task.ruleId)courseCoverage.rules[task.ruleId]=(courseCoverage.rules[task.ruleId]||0)+1;
      try {
        const found=await discovery.discover(course.orgUnitId,{includeUndated:true,includeNative:true,check:checkCancelled});
        course.counts=Object.fromEntries(TYPES.map(t=>[t,(found.activities||[]).filter(a=>a.type===t).length]));
        await checkCancelled();
        if(!found.complete)throw new Error('Incomplete discovery');
        courseCoverage.discovered=found.activities.length;
        courseCoverage.selected=found.activities.filter(a=>selectedTypesFor(job).includes(a.type)).length;
        discoveredActivities+=courseCoverage.discovered-priorDiscovered;
        course.coverage=structuredClone(courseCoverage);
        const nativeByKey=new Map((found.nativeActivities||[]).map(item=>[item.key,item.data]));
        const additional=new Set(found.activities.filter(a=>!previewed.has(`${course.orgUnitId}:${a.type}:${a.id}:${a.parentId||''}`)).map(a=>`${a.type}:${a.id}:${a.parentId||''}`)).size;
        if(reserved+additional>MAX_ACTIVITIES)throw new Error('Activity limit exceeded');
        reserved+=additional;
        for(const a of found.activities) {
          await checkCancelled();
          if(stopped())return;
          if(!TYPES.includes(a.type))throw new Error('Unsupported type');
          const taskKey=`${course.orgUnitId}:${a.type}:${a.id}:${a.parentId||''}`;
          if(previewed.has(taskKey))continue;
          const activity={type:a.type,id:a.id,parentId:a.parentId,orgUnitId:course.orgUnitId,key:a.key};
          const nativeActivity=nativeByKey.get(a.key);
          if(!nativeActivity)throw new Error('Native activity data missing from discovery');
          const resolvedActivity=job.scheduleMode==='rules'?resolveActivity(a,job.rules,selectedTypesFor(job)):selectedTypesFor(job).includes(a.type)?{status:'matched',dates:job.dates}:{status:'excluded',reason:'unselected'};
          if(resolvedActivity.status==='conflict'){courseCoverage.conflicts++;courseCoverage.conflictExamples??=[];if(courseCoverage.conflictExamples.length<5)courseCoverage.conflictExamples.push({activityId:a.id,name:String(a.name||'').slice(0,120),ruleIds:resolvedActivity.ruleIds});course.coverage=structuredClone(courseCoverage);continue;}
          if(resolvedActivity.status==='unmatched'){courseCoverage.unmatched++;course.coverage=structuredClone(courseCoverage);continue;}
          if(resolvedActivity.status==='excluded')continue;
          const taskDates=resolvedActivity.dates;
          const request={orgUnitId:course.orgUnitId,activity,dates:taskDates,dryRun:true,nativeActivity};
          const preview=await writers[a.type].updateActivityDates(request);
          job.tasks.push({orgUnitId:course.orgUnitId,activity,name:a.name,preview,...(job.scheduleMode==='rules'?{ruleId:resolvedActivity.rule.id,dates:taskDates}:{})});previewed.add(taskKey);courseCoverage.matched++;if(job.scheduleMode==='rules')courseCoverage.rules[resolvedActivity.rule.id]=(courseCoverage.rules[resolvedActivity.rule.id]||0)+1;
          course.coverage=structuredClone(courseCoverage);
          if(!['ready','unchanged'].includes(preview.status))course.previewInvalid=true;
          if(++discoveryCheckpoint%DISCOVERY_CHECKPOINT_SIZE===0)try{await checkpoint(course);}catch(error){checkpointFailure=error;throw error;}
        }
        course.coverage=courseCoverage;
        course.status=course.previewInvalid?'invalid':'valid';
      } catch(error) {if(checkpointFailure)throw checkpointFailure;if(error.code==='JOB_CANCELLED'||error.persistenceFailure)throw error;course.status='invalid';course.message='Discovery failed, was incomplete, or exceeded the 250,000-activity limit.';}
      job.progress={phase:'Discovering activities',processed:++discovered,total:job.courses.length,activities:discoveredActivities};
      await checkpoint(course);
    },async()=>{await checkCancelled();return true;});
    await checkCancelled();
    await persistProgress(true);
    updateScheduleCoverage(job);
    job.status=job.rows.some(r=>r.status==='invalid') || job.courses.some(c=>c.status!=='valid') || !job.tasks.length || job.scheduleCoverage.conflicts>0 ? 'failed':'ready';
    job.plannedTypes=[...new Set(job.tasks.map(task=>task.activity.type))];
    job.expiresAt=now()+30*60*1000;
    if(job.scheduleCoverage.conflicts)job.message=`${job.scheduleCoverage.conflicts} activities match multiple rules. Resolve every conflict and create a new preview.`;
    else if(!job.tasks.length)job.message='No eligible activities were found.';
    job.step2ElapsedMs+=Math.max(0,now()-segmentStartedAt);job.step2StartedAt=null;
    } finally {clearInterval(progressTimer);await persisting?.catch(()=>{});}
  }
  async function execute(job,{save,renew,isCancelled}) {
    // Once saving fails, no worker may start another write.
    let unsafe=false;
    const cancellationRequested=async(force=false)=>Boolean(await isCancelled(force));
    const saveTask=async index=>{try{await save(job,{tasks:[index]});}catch(error){unsafe=true;throw error;}};
    const unavailable=()=>Object.assign(Error('Worker persistence is unavailable.'),{persistenceFailure:true});
    // All scopes are checked before the first write. Only the stored confirmed plan is executed.
    const cancelledAtStart=await cancellationRequested(true);
    if(!cancelledAtStart&&job.tasks.some(t=>!writeEnabled(t.activity.type))) {job.status='failed';job.message='Required write scope is unavailable. No updates were started.';return;}
    const step3Now=now();
    job.step3StartedAt=step3Now;
    job.step3ProgressAt=step3Now;
    job.step3ElapsedMs=Number.isFinite(job.step3ElapsedMs)?job.step3ElapsedMs:0;
    let stop=Boolean(job.systemicFailure),processed=job.tasks.filter(t=>t.result&&t.result.status!=='running'&&t.result.status!=='pending').length;
    const groups=new Map();
    job.tasks.forEach((task,taskIndex)=>{if(!groups.has(task.orgUnitId))groups.set(task.orgUnitId,[]);groups.get(task.orgUnitId).push({task,taskIndex});});
    await pool([...groups.values()],6,async (group,index,stopped)=>{
     for(const {task,taskIndex} of group){
      if(stopped()||unsafe)return;
      const cancelling=await cancellationRequested();
      if(cancelling&&!['running','uncertain'].includes(task.result?.status))return;
      if(task.result?.status==='running'||(task.result?.status==='uncertain'&&task.result.error?.category==='UNCERTAIN_OUTCOME')){
        task.result={status:'uncertain',writeAttempted:true,error:{category:'UNCERTAIN_OUTCOME',stage:'interruption',message:'The activity was in flight when processing stopped. Brightspace is checked read-only; no PUT is repeated.'}};
        await saveTask(taskIndex);
        try {
          const dates=effectiveTaskDates(job,task);
          const reconciled=await writers[task.activity.type].updateActivityDates({orgUnitId:task.orgUnitId,activity:task.activity,dates,expectedSettingsFingerprint:task.preview?.settingsFingerprint,reconcileOnly:true,dryRun:false});
          if(['PERSISTENCE_FAILURE','WORKER_LEASE_INTERRUPTION'].includes(reconciled.error?.category))throw Object.assign(Error('Worker or persistence state could not be confirmed.'),{persistenceFailure:true});
          task.result=reconciled.status==='unchanged'?{...reconciled,status:task.preview?.status==='ready'?'updated':'unchanged',writeAttempted:true,error:null}:{...task.result,...(reconciled.error?{error:reconciled.error}:{})};
          if(['HTTP_API_FAILURE','API_TRANSPORT_FAILURE'].includes(reconciled.error?.category)&&(reconciled.error.httpStatus==null||[401,403,429].includes(reconciled.error.httpStatus)||reconciled.error.httpStatus>=500))stop=true;
        } catch(error) {
          if(error.code==='INVALID_SAVED_TASK_DATES'){
            task.result={status:'uncertain',writeAttempted:true,error:{category:'INVALID_SAVED_TASK_DATES',stage:'reconciliation',message:'Saved rule dates are unavailable, so the interrupted write could not be reconciled. Manual review is required; no write was repeated.'}};
            processed++;job.progress={phase:'Applying dates',processed,total:job.tasks.length};job.step3ProgressAt=now();await saveTask(taskIndex);continue;
          }
          if(error?.persistenceFailure||error?.workerLease)throw error;
          task.result.error={category:'UNCERTAIN_OUTCOME',stage:'reconciliation',message:'Read-only reconciliation could not establish the result. Manual review is required; no write was repeated.'};
        }
        processed++;job.progress={phase:'Applying dates',processed,total:job.tasks.length};job.step3ProgressAt=now();job.systemicFailure=stop;await saveTask(taskIndex);continue;
      }
      if(cancelling)return;
      if(task.result)continue;
      if(stop) {task.result={status:'skipped',writeAttempted:false,error:{message:'Stopped after a systemic API failure.'}};processed++;job.step3ProgressAt=now();await saveTask(taskIndex);continue;}
      try {await renew();} catch(error) {unsafe=true;throw error;} // Lease failure stops every worker before a later write.
      if(unsafe)return;
      let dates;
      try{dates=effectiveTaskDates(job,task);}catch(error){task.result={status:'failed',writeAttempted:false,error:{category:'INVALID_SAVED_TASK_DATES',message:'Saved rule dates are missing or invalid. No activity update was attempted.'}};processed++;job.progress={phase:'Applying dates',processed,total:job.tasks.length};job.step3ProgressAt=now();await saveTask(taskIndex);continue;}
      task.result={status:'running',writeAttempted:false};await saveTask(taskIndex);
      if(stop||stopped()||unsafe){task.result={status:'skipped',writeAttempted:false,error:{message:'Stopped before writing.'}};processed++;job.step3ProgressAt=now();await saveTask(taskIndex);continue;}
      try {
        task.result=await writers[task.activity.type].updateActivityDates({orgUnitId:task.orgUnitId,activity:task.activity,
          dates,expectedDates:task.preview.verifiedDates,beforeWrite:async()=>{if(unsafe)throw unavailable();await renew();if(unsafe)throw unavailable();if(await cancellationRequested(true))throw Object.assign(Error('Date update cancelled before dispatch.'),{code:'JOB_CANCELLED'});},dryRun:false});
      } catch(error) {
        if(error.code==='JOB_CANCELLED'){delete task.result;return;}
        if(error?.persistenceFailure||error?.workerLease){unsafe=true;throw error;}
        task.result={status:'uncertain',verifiedDates:null,writeAttempted:true,error:{category:'UNCERTAIN_OUTCOME',stage:'execution',message:'Outcome is uncertain; inspect the activity before retrying.'}};stop=true;
      }
      if(await isCancelled()&&task.result?.writeAttempted===false&&task.result.status!=='unchanged'){delete task.result;return;}
      const error=task.result.error;
      if(['HTTP_API_FAILURE','API_FAILURE','API_TRANSPORT_FAILURE'].includes(error?.category) && (error.httpStatus==null || [401,403,429].includes(error.httpStatus) || error.httpStatus>=500))stop=true;
      if(error?.category==='UNCERTAIN_OUTCOME'&&(!task.result.verifiedDates||[401,403,429].includes(error.httpStatus)||error.httpStatus>=500))stop=true;
      if(['PERSISTENCE_FAILURE','WORKER_LEASE_INTERRUPTION'].includes(error?.category)){unsafe=true;throw Object.assign(Error('Date Manager worker state could not be safely persisted.'),{persistenceFailure:true});}
      job.systemicFailure=stop;
      job.progress={phase:'Applying dates',processed:++processed,total:job.tasks.length};
      job.step3ProgressAt=now();
      await saveTask(taskIndex);
     }
    },async()=>!unsafe);
    if(unsafe)throw unavailable();
    job.progress={phase:'Applying dates',processed,total:job.tasks.length};
    const cancelled=await cancellationRequested(true);
    if(cancelled){
      for(const task of job.tasks)if(task.result?.status==='running'&&task.result.writeAttempted===false)delete task.result;
      job.status='cancelled';job.cancelledDuringStep3=true;job.message='Job cancelled. Confirmed updates are saved; activities not started remain pending.';
    } else {
    job.status=job.tasks.some(t=>['failed','skipped','uncertain','pending','running'].includes(t.result?.status))?'completedWithErrors':'completed';
    }
    job.step3ElapsedMs=(job.step3ElapsedMs||0)+Math.max(0,now()-job.step3StartedAt);
    job.step3StartedAt=null;
  }
  return {
    create,plan,execute,timers:['step2','step3'],
    // Saved results stay. An activity that was being written is checked read-only, never sent again.
    interrupt(job){
      job.status=job.status==='planning'?'validating':'queued';job.resuming=true;
      job.message='Resuming from the last saved checkpoint. Activities that were being updated are checked without sending them again.';
    },
    cancelled(job){job.cancelledDuringStep3=true;job.message='Job cancelled. Confirmed updates are saved; activities not started remain pending.';}
  };
}
module.exports={createDatesJobs,create,MAX_ACTIVITIES};
