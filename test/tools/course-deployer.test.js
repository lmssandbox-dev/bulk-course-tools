'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {direct}=require('../helpers/run-job');
const {buildReport}=require('../../src/reports');
const report=job=>buildReport({tool:'course-deployer',...job}).csv;
const {createSourceDeploymentClient}=require('../../src/tools/course-deployer/client');
const {createDeploymentJobs,parseDeploymentCsv}=require('../../src/tools/course-deployer/jobs');
function client(options={}){const calls=[];return {calls,api:createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:options.version||'1.53',oauth:{getAccessToken:async()=>{if(options.authFail)throw Error('SECRET');return 'SECRET';}},api:{read:async url=>{calls.push({url});if(url.includes('reofferedCourses'))return {ReofferedCourses:[]};return {Identifier:url.split('/').at(-1),Name:'Course',Code:'C',IsActive:options.active??false};}},http:async config=>{calls.push(config);if(options.error)throw options.error;return options.response||{status:200,data:123};}})};}
test('deployment CSV groups repeated sources, preserves IDs and rejects conflicting replica mappings',()=>{
 const rows=parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n10,,20,\n10,,21,\n10,,20,\n11,,20,\n30,,30,\n,,,\n40,,50,\n50,,60,');
 assert.deepEqual(rows.map(r=>r.status),['invalid','pending','duplicate','invalid','invalid','ignored','invalid','pending']);
 assert.equal(rows[1].sourceId,'10');assert.equal(rows[1].targetId,'21');
 for(const text of ['id,target\n1,2','SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n','SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n"bad','x'.repeat(16385)])assert.throws(()=>parseDeploymentCsv(text));
});
test('source-specific validation, inactive targets and API version requirements',async()=>{
 const s=client();await s.api.source('10');assert.match(s.calls[0].url,/sourceCourses\/10\/reofferedCourses$/);await s.api.target('20');
 assert.equal((await client({active:true}).api.target('20')).isActive,true);await assert.rejects(()=>client({version:'1.49'}).api.source('10'));
});
test('deployment sends one restricted POST with target array after persistence hook',async()=>{
 const s=client();let persisted=false;const r=await s.api.deploy('10',['20','21','20'],async()=>{persisted=true;});
 assert.equal(persisted,true);assert.equal(r.status,'submitted');assert.equal(r.deploymentId,'123');assert.equal(r.targets.length,2);
 assert.equal(s.calls.length,1);assert.equal(s.calls[0].method,'POST');assert.match(s.calls[0].url,/sourceCourses\/10\/deploy$/);
 assert.deepEqual(s.calls[0].data,{TargetCourseOfferingIds:[20,21]});assert.equal(s.calls[0].maxRedirects,0);
 await assert.rejects(()=>s.api.deploy('10',['10']));assert.equal(s.calls.length,1);
});
test('207 response retains deployment ID and per-target failures without leaking raw text',async()=>{
 const s=client({response:{status:207,data:{SourceCourseDeployId:99,FailedOrgUnitsIds:['21'],FailedOrgUnitsWithInfoStr:'SECRET'}}});
 const r=await s.api.deploy('10',['20','21']);assert.equal(r.status,'submittedWithErrors');assert.deepEqual(r.targets.map(t=>t.status),['submitted','failed']);assert.equal(JSON.stringify(r).includes('SECRET'),false);
});
test('lost/malformed responses are uncertain; explicit rejection is failed; no POST is retried',async()=>{
 for(const options of [{error:Error('SECRET')},{response:{status:200,data:{unexpected:true}}},{error:{response:{status:403}}}]){
  const s=client(options),r=await s.api.deploy('10',['20']);assert.equal(r.status,options.error?.response?'failed':'uncertain');assert.equal(s.calls.length,1);assert.equal(JSON.stringify(r).includes('SECRET'),false);
 }
 const s=client({authFail:true}),r=await s.api.deploy('10',['20']);assert.equal(r.writeAttempted,false);assert.equal(s.calls.length,0);
});
test('lease/persistence failure prevents deployment POST',async()=>{
 const s=client();await assert.rejects(()=>s.api.deploy('10',['20'],async()=>{throw Error('storage unavailable');}));assert.equal(s.calls.length,0);
});
function workflow({badTarget=false,result='submitted',enabled=true}={}){
 const calls=[];const engine=direct(createDeploymentJobs({enabled:()=>enabled,client:{source:async id=>{calls.push('source');return {orgUnitId:id,name:'Source'};},target:async id=>{calls.push('target');if(badTarget)throw Error();return {orgUnitId:id,name:'Replica',isActive:false};},setActive:async(id,active,before)=>{await before();calls.push(active?'activate':'deactivate');return {status:'updated',verifiedActive:active,writeAttempted:true};},deploy:async(source,targets,before)=>{await before();calls.push({source,targets});return {status:result,writeAttempted:true};}}}));
 const job={kind:'sourceDeployment',rows:parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n10,,20,\n10,,21,\n11,,22,'),tasks:[]};
 return {engine,job,calls};
}
test('deployment planner is read-only; valid mappings group replicas by source',async()=>{
 const s=workflow();await s.engine.plan(s.job,async()=>{});assert.equal(s.job.status,'ready');assert.equal(s.job.tasks.length,2);assert.equal(s.job.tasks[0].targets.length,2);assert.ok(s.calls.every(c=>typeof c==='string'));
 await s.engine.execute(s.job,async()=>{},async()=>{});assert.equal(s.job.status,'activated');assert.equal(s.calls.filter(c=>typeof c==='object').length,2);
});
test('deployment skips source/target preflight reads while retaining activation and scope checks',async()=>{
 const s=workflow({badTarget:true});await s.engine.plan(s.job,async()=>{});assert.equal(s.calls.length,0);
 await s.engine.execute(s.job,async()=>{},async()=>{});assert.equal(s.job.status,'activated');
 assert.equal(s.calls.includes('source'),false);assert.equal(s.calls.includes('target'),false);
 assert.ok(s.calls.includes('deactivate'));assert.ok(s.calls.includes('activate'));
 const blocked=workflow({enabled:false});await blocked.engine.plan(blocked.job,async()=>{});
 await blocked.engine.execute(blocked.job,async()=>{},async()=>{});assert.equal(blocked.job.status,'failed');assert.equal(blocked.calls.length,0);
});
test('uncertain source-group outcome does not block unrelated batches',async()=>{
 const s=workflow({result:'uncertain'});await s.engine.plan(s.job,async()=>{});await s.engine.execute(s.job,async()=>{},async()=>{});
 assert.equal(s.job.status,'outcomeUnknown');assert.equal(s.job.tasks[1].result.status,'uncertain');assert.equal(s.calls.filter(c=>typeof c==='object').length,2);
});

const {courseStatusPayload}=require('../../src/tools/course-deployer/client');
const course=()=>({Identifier:'20',Name:'Replica',Code:'CODE',IsActive:true,StartDate:null,EndDate:'2027-01-01T00:00:00Z',Description:{Html:'<p>Keep</p>',Text:'Keep'},CanSelfRegister:false,LocaleId:null,ForceLocale:false,ShowAddressBook:true});
test('course active-state writer preserves settings, reconciles lost PUT response and never repeats PUT',async()=>{
 for(const version of ['1.53','1.54']){
  let row=course(),puts=0,hooks=0;
  const api=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:version,oauth:{getAccessToken:async()=> 'token'},api:{read:async()=>structuredClone(row)},http:async config=>{
   puts++;assert.equal(config.method,'PUT');assert.equal(config.data.Name,row.Name);assert.deepEqual(config.data.Description,{Content:'<p>Keep</p>',Type:'Html'});
   assert.equal('LocaleId' in config.data,version==='1.54');row.IsActive=config.data.IsActive;throw Error('response lost');
  }});
  const result=await api.setActive('20',false,async()=>{hooks++;});assert.equal(result.status,'updated');assert.equal(result.verifiedActive,false);assert.equal(hooks,1);assert.equal(puts,1);
  assert.equal((await api.setActive('20',false)).status,'unchanged');assert.equal(puts,1);
  assert.equal((await api.setActive('20',true)).status,'updated');assert.equal(puts,2);
 }
});
test('incomplete settings and storage failure prevent course PUT; changed settings fail verification',async()=>{
 for(const mode of ['missing','storage','changed','unverified']){
  let row=course(),puts=0,reads=0;if(mode==='missing')delete row.Code;
  const api=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',oauth:{getAccessToken:async()=> 'token'},api:{read:async()=>{if(++reads>1&&mode==='unverified')throw Error();return structuredClone(row);}},http:async()=>{puts++;row.IsActive=false;row.Name='Unexpected change';return {status:200};}});
  const run=()=>api.setActive('20',false,async()=>{if(mode==='storage')throw Error('lost lease');});
  if(mode==='storage')await assert.rejects(run);else assert.equal((await run()).status,'failed');
  assert.equal(puts,['missing','storage'].includes(mode)?0:1);
 }
 assert.throws(()=>courseStatusPayload({...course(),ShowAddressBook:undefined},false,'1.54'));
});
test('prepare verifies only the current batch inactive before deploy and automatically reactivates accepted replicas',async()=>{
 const s=workflow();await s.engine.plan(s.job,async()=>{});assert.equal(s.calls.includes('deactivate'),false);
 await s.engine.execute(s.job,async()=>{},async()=>{});
 assert.equal(s.calls.filter(c=>c==='deactivate').length,3);assert.equal(s.calls.includes('activate'),true);
 for(const task of s.job.tasks){assert.ok(task.targets.every(t=>t.deactivation.verifiedActive===false));assert.ok(task.targets.every(t=>t.activation.verifiedActive===true));}
 const submissions=structuredClone(s.job.tasks.map(t=>t.result));
 await s.engine.activate(s.job,async()=>{},async()=>{});assert.equal(s.job.status,'activated');assert.equal(s.calls.filter(c=>c==='activate').length,3);assert.deepEqual(s.job.tasks.map(t=>t.result),submissions);
});
test('failed deactivation blocks every deploy',async()=>{
 let posts=0;const engine=direct(createDeploymentJobs({enabled:()=>true,client:{source:async()=>{},target:async()=>({isActive:true}),setActive:async()=>({status:'failed',verifiedActive:true}),deploy:async()=>{posts++;}}}));
 const job={tasks:[{sourceId:'10',targets:[{orgUnitId:'20'}]}]};await engine.execute(job,async()=>{},async()=>{});assert.equal(posts,0);assert.equal(job.status,'failed');
});
test('activation interruption retains deployment IDs and allows status reconciliation',()=>{
 const job={kind:'sourceDeployment',operation:'activate',tasks:[{result:{status:'submitted',deploymentId:'123'},targets:[{activation:{status:'running',writeAttempted:true}}]}]};
 createDeploymentJobs({}).interrupt(job);assert.equal(job.status,'activationWithErrors');assert.equal(job.tasks[0].result.deploymentId,'123');assert.equal(job.tasks[0].targets[0].activation.status,'failed');
});

test('source validation succeeds when only optional name lookup is forbidden',async()=>{
 const calls=[];const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',api:{read:async url=>{calls.push(url);if(url.includes('reofferedCourses'))return {ReofferedCourses:[]};throw {status:403,message:'SECRET'};}}});
 const source=await c.source('9532');assert.equal(source.name,'Source Course 9532');assert.equal(source.orgUnitId,'9532');assert.match(source.warning,/HTTP 403/);assert.equal(calls.length,2);
 const engine=direct(createDeploymentJobs({enabled:()=>true,client:{source:c.source,target:async orgUnitId=>({orgUnitId,name:'Replica',isActive:true})}}));
 const job={rows:parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n9532,,8062,\n9532,,8063,'),tasks:[]};
 await engine.plan(job,async()=>{});assert.equal(job.status,'ready');assert.equal(job.tasks[0].targets.length,2);assert.equal(job.rows[0].message,undefined);assert.equal(calls.length,2);
});
test('source validation errors cannot be bypassed by optional metadata fallback',async()=>{
 for(const status of [401,403,404,429,500]){
  let calls=0;const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',api:{read:async()=>{calls++;throw {status,message:'SECRET'};}}});
  await assert.rejects(()=>c.source('9532'),e=>e.stage==='source'&&e.httpStatus===status&&!e.message.includes('SECRET'));assert.equal(calls,status===429?3:1);
 }
 const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',api:{read:async()=>({})}});
 await assert.rejects(()=>c.source('9532'),e=>e.reason==='INVALID_RESPONSE');
});
test('replica validation reports the failing ID, version and status without raw errors',async()=>{
 const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',api:{read:async()=>{throw {status:404,message:'SECRET'};}}});
 const engine=direct(createDeploymentJobs({enabled:()=>true,client:{source:async()=>({name:'Source'}),target:c.target}}));
 const job={rows:parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n9532,,8062,'),tasks:[]};
 await engine.plan(job,async()=>{});assert.equal(job.status,'ready');
 await assert.rejects(()=>c.target('8062'),e=>/Replica.*8062.*LP 1.53, HTTP 404/.test(e.message)&&!e.message.includes('SECRET'));
});

test('10,000 mappings are accepted and split into bounded deployment batches',async()=>{
 const csv='SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n'+Array.from({length:10000},(_,i)=>`1,,${i+2},`).join('\n');
 const rows=parseDeploymentCsv(csv);assert.equal(rows.length,10000);
 assert.throws(()=>parseDeploymentCsv(csv+'\n1,10002'),/10,000/);
 assert.throws(()=>parseDeploymentCsv(' '.repeat(5*1024*1024+1)),/5 MB/);
 const jobs=direct(createDeploymentJobs({enabled:()=>true,client:{source:async()=>({name:'Source'}),target:async id=>({orgUnitId:id,name:'Replica'})}}));
 const job={rows,tasks:[]};await jobs.plan(job,async()=>{});
 assert.equal(job.status,'ready');assert.equal(job.tasks.length,100);
 assert.ok(job.tasks.every(t=>t.targets.length===100));
 assert.equal(new Set(job.tasks.flatMap(t=>t.targets.map(r=>r.orgUnitId))).size,10000);
});

function batchScenario(outcomes,{preparationError,validationError}={}){
 const events=[],job={tasks:outcomes.map((_,i)=>({sourceId:String(i+1),targets:[{orgUnitId:String(i+101)}]}))};
 const engine=direct(createDeploymentJobs({enabled:()=>true,client:{
 source:async id=>{if(validationError&&id==='1')throw validationError;},target:async()=>({isActive:false}),
 setActive:async(id,desired,before)=>{await before();events.push(`${desired?'activate':'prepare'}:${id}`);if(preparationError&&id==='101')return {status:'failed',error:preparationError};return {status:'updated',verifiedActive:desired};},
 deploy:async(id,targets,before)=>{await before();events.push(`deploy:${id}`);const outcome=outcomes[Number(id)-1];return {...outcome,targets:targets.map(orgUnitId=>({orgUnitId,status:outcome.status}))};}
 }}));
 return {job,events,run:()=>engine.execute(job,async()=>{},async()=>{}),engine};
}
test('isolated rejection and uncertain outcome continue; batches prepare just in time',async()=>{
 const s=batchScenario([{status:'failed',error:{httpStatus:400}},{status:'uncertain',error:{httpStatus:null}},{status:'submitted'}]);await s.run();
 for(let i=1;i<=3;i++)assert.ok(s.events.indexOf(`prepare:${100+i}`)<s.events.indexOf(`deploy:${i}`));assert.ok(s.events.indexOf('activate:103')>s.events.indexOf('deploy:3'));
 assert.equal(s.job.status,'outcomeUnknown');
});
test('isolated preparation failures leave other batches available',async()=>{
 for(const options of [{preparationError:{httpStatus:404}},{preparationError:{httpStatus:400}}]){
 const s=batchScenario([{status:'submitted'},{status:'submitted'}],options);await s.run();
 assert.equal(s.job.tasks[0].result.targets[0].status,'notAttempted');assert.equal(s.job.tasks[1].result.status,'submitted');assert.equal(s.job.status,'submittedWithErrors');
 }
});
test('authentication and repeated outages stop new groups while in-flight groups finish',async()=>{
 for(const status of [401,429]){
 const s=batchScenario([...Array.from({length:8},()=>({status:'failed',error:{httpStatus:status}})),{status:'submitted'}]);await s.run();
 assert.equal(s.events.includes('prepare:109'),false);assert.equal(s.job.tasks[8].result.targets[0].status,'notAttempted');
 }
 const s=batchScenario([...Array.from({length:8},()=>({status:'uncertain',error:{httpStatus:503}})),{status:'submitted'}]);await s.run();
 assert.equal(s.events.includes('prepare:109'),false);assert.equal(s.job.tasks[8].result.status,'skipped');
});
test('429 respects Retry-After and retries only explicit rejection with renewed intent',async()=>{
 let calls=0,hooks=0;const waits=[];
 const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',oauth:{getAccessToken:async()=> 'token'},delay:async ms=>waits.push(ms),http:async()=>{if(++calls===1)throw {response:{status:429,headers:{'retry-after':'2'}}};return {status:200,data:123};}});
 assert.equal((await c.deploy('1',['101'],async()=>{hooks++;})).status,'submitted');assert.deepEqual(waits,[2000]);assert.equal(calls,2);assert.equal(hooks,2);
});
test('long Retry-After never retries early and storage failure during retry stops POST',async()=>{
 for(const long of [true,false]){
 let calls=0,hooks=0;const waits=[];
 const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',oauth:{getAccessToken:async()=> 'token'},delay:async ms=>waits.push(ms),http:async()=>{calls++;throw {response:{status:429,headers:{'retry-after':long?'120':'0'}}};}});
 const run=()=>c.deploy('1',['101'],async()=>{if(++hooks===2)throw Error('storage');});
 if(long){assert.equal((await run()).status,'failed');assert.deepEqual(waits,[]);}else await assert.rejects(run,/storage/);
 assert.equal(calls,1);
 }
});
test('activation excludes failed and not-attempted replicas',async()=>{
 const s=batchScenario([{status:'failed',error:{httpStatus:400}},{status:'submitted'}]);await s.run();s.events.length=0;
 await s.engine.activate(s.job,async()=>{},async()=>{});
 assert.deepEqual(s.events,[]);assert.equal(s.job.tasks[0].targets[0].activation,undefined);
});
test('results and CSV keep separate outcomes for batches sharing a source',()=>{
 const job={_id:'j',status:'submittedWithErrors',rows:[{sourceId:'1',targetId:'101',status:'valid'},{sourceId:'1',targetId:'102',status:'valid'}],tasks:[{sourceId:'1',targets:[{orgUnitId:'101'}],result:{status:'submitted',deploymentId:'first'}},{sourceId:'1',targets:[{orgUnitId:'102'}],result:{status:'failed',error:{message:'Rejected'},targets:[{orgUnitId:'102',status:'failed'}]}}]};
 const lines=report(job).split('\r\n');assert.match(lines[1],/first/);assert.doesNotMatch(lines[2],/first/);assert.match(lines[2],/Rejected/);
});

test('3,000 sources and 5,000 replicas continue after the first batch is rejected',async()=>{
 let submissions=0,prepared=0;
 const jobs=direct(createDeploymentJobs({enabled:()=>true,client:{source:async()=>({name:'Source'}),target:async orgUnitId=>({orgUnitId,name:'Replica',isActive:false}),setActive:async()=>{prepared++;return {status:'unchanged',verifiedActive:false};},deploy:async(source,targets)=>{const status=++submissions===1?'failed':'submitted';return {status,error:status==='failed'?{httpStatus:400}:undefined,targets:targets.map(orgUnitId=>({orgUnitId,status}))};}}}));
 const mappings=Array.from({length:5000},(_,i)=>`${i%3000+1},,${i+10001},`);
 const job={rows:parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n'+mappings.join('\n')),tasks:[]};
 await jobs.plan(job,async()=>{});await jobs.execute(job,async()=>{},async()=>{});
 assert.equal(submissions,3000);assert.equal(prepared,9998);assert.equal(job.status,'submittedWithErrors');
 assert.equal(job.tasks.flatMap(t=>t.result.targets).filter(r=>r.status==='submitted').length,4998);
});

test('deployment diagnostics survive into the CSV without credentials or executable markup',async()=>{
 const token='private-access-token',credential='private-client-secret';
 const response={status:403,headers:{'X-Request-ID':'request-123','set-cookie':'session=hidden-cookie'},data:{Message:`Feature denied <script>alert(1)</script> ${token} ${credential}`,Errors:[{Message:'Check deployment configuration'}],client_secret:credential,access_token:token,unrelated:'hidden-body-field'}};
 const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.53',oauth:{getAccessToken:async()=>token},http:async()=>{throw {response,config:{headers:{Authorization:`Bearer ${token}`}}};}});
 const result=await c.deploy('1',['101']);
 assert.equal(result.error.httpStatus,403);assert.match(result.error.responseDetails,/Feature denied/);assert.match(result.error.requestId,/request-123/);
 const job={_id:'j',status:'failed',rows:[{sourceId:'1',targetId:'101',status:'valid'}],tasks:[{sourceId:'1',targets:[{orgUnitId:'101'}],result}]};
 const csv=report(job);
 assert.match(csv,/403/);assert.match(csv,/Feature denied/);
 assert.match(csv,/Deployment HTTP status/);assert.match(csv,/Brightspace error details/);assert.match(csv,/request-123/);
 for(const output of [JSON.stringify(result),csv])for(const secret of [token,credential,'hidden-cookie','hidden-body-field'])assert.equal(output.includes(secret),false);
});
test('diagnostics omit HTML and transport internals, bound messages and tolerate missing response',()=>{
 const {deploymentDiagnostics}=require('../../src/tools/course-deployer/diagnostics');
 assert.deepEqual(deploymentDiagnostics(undefined,'token'),{});
 assert.deepEqual(deploymentDiagnostics({status:502,data:'<html>private proxy page</html>'}),{httpStatus:502});
 const d=deploymentDiagnostics({status:400,data:{Message:'x'.repeat(20000),Errors:Array.from({length:30},(_,i)=>({Message:`Error ${i}`}))}});
 assert.ok(d.responseDetails.length<11000);
 const plain=deploymentDiagnostics({status:403,data:'Denied Bearer abc123 user@example.com access_token=secret'});
 assert.doesNotMatch(plain.responseDetails,/abc123|user@example.com|=secret/);
});

test('explicitly rejected deployments release reservations while uncertain and accepted copies remain protected',()=>{
 const {reservesCourses}=require('../../src/tools/course-deployer/outcomes');
 const task={sourceId:'1',targets:[{orgUnitId:'101',deactivation:{status:'updated'}}],result:{status:'failed',writeAttempted:true,error:{httpStatus:403},targets:[{orgUnitId:'101',status:'failed'}]}};
 assert.equal(reservesCourses(task),false);
 for(const status of ['submitted','uncertain','running'])assert.equal(reservesCourses({...task,result:{...task.result,status}}),true);
 assert.equal(reservesCourses({...task,result:{...task.result,error:{httpStatus:503}}}),true);
 assert.equal(reservesCourses({...task,result:{...task.result,targets:[{orgUnitId:'101',status:'submitted'}]}}),true);
 assert.equal(reservesCourses({...task,result:undefined}),true);
});

test('four-column mappings resolve codes, reject mismatches and deduplicate aliases',async()=>{
 const header='SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n';
 const engine=direct(createDeploymentJobs({enabled:()=>true,resolveCode:async code=>({SOURCE:'1',TARGET:'2',OTHER:'3'})[code]||Promise.reject(Error()),client:{source:async orgUnitId=>({orgUnitId,name:'source'}),target:async orgUnitId=>({orgUnitId,name:'target'})}}));
 const run=async csv=>{const job={rows:parseDeploymentCsv(header+csv),tasks:[]};await engine.plan(job,async()=>{});return job;};
 const job=await run(',SOURCE,,TARGET\n1,,2,');assert.equal(job.status,'ready');assert.equal(job.tasks[0].targets.length,1);assert.equal(job.rows[1].status,'duplicate');
 assert.equal((await run('3,SOURCE,2,TARGET')).status,'failed');
 assert.equal((await run(',SOURCE,,TARGET\n,OTHER,,TARGET')).status,'failed');
 assert.equal((await run(',SOURCE,,TARGET\n,TARGET,,OTHER')).status,'failed');
 assert.equal((await run('1,SOURCE,2,TARGET')).status,'ready');
});

test('legacy two-column deployment CSV is rejected',()=>{assert.throws(()=>parseDeploymentCsv('SourceOrgUnitId,ReplicaOrgUnitId\n1,2'),/Headers must be/);});

test('parallel source groups preserve inactive-before-POST and active-before-next-batch ordering',async()=>{
 const states=new Map(),inFlight=new Set(),events=[];let active=0,max=0;
 const job={tasks:Array.from({length:20},(_,i)=>({sourceId:String(i%10+1),targets:[{orgUnitId:String(i+101)}]}))};
 const engine=direct(createDeploymentJobs({enabled:()=>true,client:{
  source:async()=>{},target:async id=>({isActive:states.get(id)??true}),
  setActive:async(id,value,before)=>{await before();states.set(id,value);events.push(`${id}:${value}`);return {status:'updated',verifiedActive:value};},
  deploy:async(source,targets,before)=>{
   assert.equal(inFlight.has(source),false);inFlight.add(source);active++;max=Math.max(max,active);
   for(const id of targets)assert.equal(states.get(id),false);
   await before();await new Promise(r=>setImmediate(r));events.push('post:'+targets[0]);active--;inFlight.delete(source);
   return {status:'submitted',targets:targets.map(orgUnitId=>({orgUnitId,status:'submitted'}))};
  }
 }}));
 await engine.execute(job,async(_j,dirty)=>assert.equal(dirty.tasks.length,1),async()=>{});
 assert.equal(max,8);assert.equal(job.status,'activated');assert.ok([...states.values()].every(Boolean));
 for(let source=0;source<10;source++)assert.ok(events.indexOf(`${source+101}:true`)<events.indexOf(`${source+111}:false`));
});

test('parallel deployment preview caches repeated codes and course reads and batches checkpoints',async()=>{
 const codeReads=new Map();let sourceReads=0,targetReads=0,saves=0;
 const engine=direct(createDeploymentJobs({enabled:()=>true,resolveCode:async code=>{codeReads.set(code,(codeReads.get(code)||0)+1);return code==='SOURCE'?'1':code.slice(1);},client:{source:async()=>{sourceReads++;return {name:'Source'};},target:async orgUnitId=>{targetReads++;return {orgUnitId,name:'Replica'};}}}));
 const job={rows:parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n'+Array.from({length:100},(_,i)=>`,SOURCE,,R${i%50+101}`).join('\n')),tasks:[]};
 await engine.plan(job,async()=>{saves++;});assert.equal(job.status,'ready');assert.equal(sourceReads,0);assert.equal(targetReads,0);assert.equal(codeReads.get('SOURCE'),1);assert.equal(saves,6);assert.equal(job.tasks[0].targets.length,50);
});

test('activation retry uses only the affected task checkpoint and preserves saved deployment results',async()=>{
 const submitted={status:'submitted',deploymentId:'saved'};
 const job={tasks:[{sourceId:'1',result:submitted,targets:[{orgUnitId:'101',deactivation:{status:'updated'},activation:{status:'failed'}}]},{sourceId:'2',result:{status:'failed'},targets:[{orgUnitId:'102',deactivation:{status:'updated'}}]}]};
 const snapshots=[],writes=[];
 const engine=direct(createDeploymentJobs({enabled:()=>true,client:{setActive:async(id,active,before)=>{await before();assert.equal(snapshots.at(-1).activation.writeAttempted,true);writes.push(id);return {status:'updated',verifiedActive:active};},deploy:async()=>assert.fail('retry must not deploy')}}));
 await engine.activate(job,async(j,dirty)=>{assert.deepEqual(dirty,{tasks:[0]});snapshots.push(structuredClone(j.tasks[0].targets[0]));},async()=>{});
 assert.deepEqual(writes,['101']);assert.equal(snapshots.length,3);assert.equal(snapshots.at(-1).activation.status,'updated');assert.deepEqual(job.tasks[0].result,submitted);
});

test('automatic deployment mapping excludes mismatched pairs without detail requests and reports excluded rows',async()=>{
 let codes=0;const sent=[];
 const engine=direct(createDeploymentJobs({enabled:()=>true,resolveCode:async code=>{codes++;return {S:'1',T:'2'}[code];},client:{source:async()=>({}),target:async()=>({isActive:false}),setActive:async(id,active)=>({status:'updated',verifiedActive:active}),deploy:async(s,targets)=>{sent.push(...targets);return {status:'submitted',targets:targets.map(orgUnitId=>({orgUnitId,status:'submitted'}))};}}}));
 const job={rows:parseDeploymentCsv('SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode\n1,,3,\n1,S,2,T\n9,S,4,'),tasks:[]};
 await engine.plan(job,async()=>{});assert.equal(job.status,'ready');assert.equal(codes,2);assert.equal(job.rows[2].status,'invalid');
 await engine.execute(job,async()=>{},async()=>{});assert.deepEqual(sent.sort(),['2','3']);assert.match(report(job),/invalid","notAttempted/);
});

test('deployment code lookup always sends an exact filter and rejects ambiguous results',async()=>{
 let ambiguous=false;const c=createSourceDeploymentClient({baseUrl:'https://tenant.example',lpVersion:'1.63',api:{list:async url=>{const u=new URL(url);assert.equal(u.searchParams.get('exactOrgUnitCode'),'S001');assert.equal(u.searchParams.has('orgUnitCode'),false);return ambiguous?[{Identifier:'1',Code:'S001'},{Identifier:'2',Code:'S001'}]:[{Identifier:'1',Code:'S001'}];}}});
 assert.equal(await c.resolveCode('S001'),'1');ambiguous=true;await assert.rejects(()=>c.resolveCode('S001'),/exactly one/);
});
