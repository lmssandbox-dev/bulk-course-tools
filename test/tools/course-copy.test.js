'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseCopyCsv,selection,COMPONENTS,HEADERS,createCopyJobs}=require('../../src/tools/course-copy/jobs');
const {createCopyClient}=require('../../src/tools/course-copy/client');
const {codesFor}=require('../helpers/course-codes');
const {direct}=require('../helpers/run-job');
const {buildReport}=require('../../src/reports');
const report=job=>buildReport({tool:'course-copy',...job}).csv;
const csv=rows=>HEADERS.join(',')+'\n'+rows;
const jobs=(client={},site=codesFor())=>direct(createCopyJobs({client,courseCodes:site.courseCodes}));
const job=rows=>({kind:'courseCopy',rows:parseCopyCsv(csv(rows)),tasks:[],components:null});
test('copy CSV requires the two code columns and a code on both sides; choices are allowlisted',()=>{
 assert.equal(COMPONENTS.length,35);assert.equal(parseCopyCsv(csv('1,2')).length,1);
 assert.throws(()=>parseCopyCsv('OriginOrgUnitId,OriginOrgUnitCode,DestinationOrgUnitId,DestinationOrgUnitCode\n1,,2,'));
 assert.equal(parseCopyCsv(csv(',')).at(0).status,'invalid');
 assert.throws(()=>selection('selected',[]));assert.throws(()=>selection('selected',['Other']));assert.throws(()=>selection('bad',[]));
 assert.equal(selection('all',['Other']),null);assert.deepEqual(selection('selected',['Content','Content','Quizzes']),['Content','Quizzes']);
});
test('preview looks up each code once, deduplicates, and blocks unknown and shared codes, self-copy, conflicts and chains',async()=>{
 const site=codesFor({A:{id:1,name:'Biology'},B:{id:2}}),good=job('A,B\nA,B\nA,5');await jobs({copy:async()=>assert.fail('a preview never copies')},site).plan(good);
 assert.equal(good.status,'ready');assert.deepEqual(good.tasks,[{row:2,originId:'1',destinationId:'2'},{row:4,originId:'1',destinationId:'5'}]);assert.equal(good.rows[1].status,'duplicate');assert.equal(good.rows[0].originName,'Biology');assert.deepEqual(site.asked.sort(),['5','A','B']);
 for(const [rows,message] of [['1,1',/must differ/],['1,3\n2,3',/only one origin/],['1,2\n2,3',/cannot also be an origin/],['unknown,2',/unknown was not found/],['1,SHARED',/SHARED belongs to 2/]]){const j=job(rows);await jobs({},codesFor({SHARED:[{id:8},{id:9}]})).plan(j);assert.equal(j.status,'failed');assert.match(j.rows[0].message,message);assert.match(report(j),/"invalid"/);}
});
test('native copy uses only POST with selection/null and status GET with token; no reset or activation',async()=>{
 const requests=[],reads=[];let barriers=0;
 const c=createCopyClient({leRoot:'https://tenant/d2l/api/le/1.99',oauth:{getAccessToken:async()=>'secret'},http:async r=>{requests.push(r);return {status:202,data:{JobToken:'token123'}};},api:{read:async url=>{reads.push(url);return {Status:'COMPLETE_WITH_ERRORS'};}}});
 for(const components of [null,['Content','Quizzes']])assert.equal((await c.copy('1','2',components,async()=>{barriers++;})).status,'PENDING');
 assert.equal(barriers,2);assert.equal(requests[0].method,'POST');assert.deepEqual(requests[0].data,{SourceOrgUnitId:1,Components:null,CallbackUrl:null});assert.deepEqual(requests[1].data.Components,['Content','Quizzes']);assert.equal(requests[0].maxRedirects,0);
 assert.equal(await c.check('2','token123'),'COMPLETE_WITH_ERRORS');assert.equal(reads[0],'https://tenant/d2l/api/le/1.99/import/2/copy/token123');
});
test('ambiguous responses and transport failures are uncertain without retry; definite rejections are failed',async()=>{
 for(const response of [null,400,403,429,500]){
  let calls=0;const c=createCopyClient({leRoot:'https://tenant/d2l/api/le/1.99',oauth:{getAccessToken:async()=>'secret'},http:async()=>{calls++;throw {response:{status:response}};}});
  const r=await c.copy('1','2',null,async()=>{});assert.equal(calls,1);assert.equal(r.status,[400,403,429].includes(response)?'failed':'uncertain');
 }
});
test('durable pre-POST checkpoint, systemic stop, and restart never replay a copy',async()=>{
 const j=job(Array.from({length:16},(_,i)=>`1,${i+2}`).join('\n'));let calls=0,saves=0;
 const worker=jobs({copy:async()=>{assert.ok(saves>0);calls++;return {status:'uncertain'};}});
 await worker.plan(j,async()=>{});await worker.execute(j,async()=>{saves++;},async()=>{});assert.equal(calls,8);assert.equal(j.tasks[8].result.status,'notAttempted');
 worker.interrupt(j);await worker.execute(j,async()=>{},async()=>{});assert.equal(calls,8);assert.equal(j.tasks[0].result.status,'uncertain');
});
test('status checks skip terminal results and retain tokens/status when checking fails',async()=>{
 const j=job('1,2\n1,3');const checked=[];const worker=jobs({check:async dest=>{checked.push(dest);throw Error();}});await worker.plan(j,async()=>{});
 j.operation='check';j.tasks[0].result={status:'COMPLETE',jobToken:'saved'};j.tasks[1].result={status:'PROCESSING',jobToken:'pending'};
 await worker.execute(j,async()=>{},async()=>{});assert.deepEqual(checked,['3']);assert.equal(j.tasks[0].result.status,'COMPLETE');assert.equal(j.tasks[1].result.status,'PROCESSING');assert.equal(j.status,'copiesInProcess');
 assert.deepEqual(j.copyCheckProgress,{processed:1,total:1,completed:0,stillProcessing:0,needsReview:1});assert.equal(j.copyCheckStartedAt,null);assert.ok(j.copyCheckElapsedMs>=0);
 const done=jobs({check:async()=>'COMPLETE'});await done.execute(j,async()=>{},async()=>{});assert.equal(j.status,'copiesConcluded');
});
test('report includes every row and saved cumulative statuses, quotes formulas',()=>{
 const j=job('1,2');j.rows[0].originName='=formula';j.tasks=[{row:2,originId:'1',destinationId:'2',result:{status:'COMPLETE',jobToken:'t'}}];j.status='copiesConcluded';assert.match(report(j),/'=formula/);assert.match(report(j),/COMPLETE/);
});


test('5,000 copies submit with at most eight workers and checkpoint each intent and response',async()=>{
 const j=job(Array.from({length:5000},(_,i)=>`1,${i+2}`).join('\n'));let active=0,max=0,calls=0;const durable=new Map();
 const worker=jobs({copy:async(_origin,destination)=>{assert.equal(durable.get(destination),'uncertain');active++;max=Math.max(max,active);await new Promise(resolve=>setImmediate(resolve));active--;calls++;return {status:'PENDING',jobToken:'t'+destination};}});
 await worker.plan(j,async()=>{});
 await worker.execute(j,async(job,dirty)=>{assert.equal(dirty.tasks.length,1);const t=job.tasks[dirty.tasks[0]];durable.set(t.destinationId,t.result.status);},async()=>{});
 assert.equal(max,8);assert.equal(active,0);assert.equal(calls,5000);assert.equal(j.status,'copiesInProcess');assert.ok([...durable.values()].every(s=>s==='PENDING'));
});
test('checkpoint failure drains active workers and never sends the uncheckpointed copy',async()=>{
 const j=job(Array.from({length:12},(_,i)=>`1,${i+2}`).join('\n'));const sent=[];
 const worker=jobs({copy:async(_o,d)=>{await new Promise(r=>setImmediate(r));sent.push(d);return {status:'PENDING',jobToken:d};}});await worker.plan(j,async()=>{});
 await assert.rejects(()=>worker.execute(j,async(_j,dirty)=>{if(dirty.tasks[0]===0)throw Error('storage');},async()=>{}),/storage/);
 assert.equal(sent.includes('2'),false);assert.equal(sent.includes('10'),false);const done=sent.length;await new Promise(r=>setImmediate(r));assert.equal(sent.length,done);
});


test('native result checks overlap up to eight workers',async()=>{
 const j=job(Array.from({length:24},(_,i)=>`1,${i+2}`).join('\n'));let active=0,peak=0;
 const worker=jobs({check:async()=>{peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));active--;return 'COMPLETE';}});
 await worker.plan(j,async()=>{});j.operation='check';for(const t of j.tasks)t.result={status:'PENDING',jobToken:'token'};
 await worker.execute(j,async()=>{},async()=>{});assert.equal(peak,8);assert.equal(active,0);assert.equal(j.status,'copiesConcluded');
});

test('cancelling validation stops the lookup without any copy submissions',async()=>{
 const j=job('1,2\n1,3');let checked=0;
 await assert.rejects(()=>jobs({copy:async()=>assert.fail('validation must never copy')}).plan(j,async()=>{},async()=>{if(++checked===2)throw Object.assign(Error('cancelled'),{code:'JOB_CANCELLED'});}),{code:'JOB_CANCELLED'});
 assert.equal(j.tasks.length,0);assert.equal(j.rows[1].status,'pending');
});
