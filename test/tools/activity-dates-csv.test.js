'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseCourseCsv}=require('../../src/tools/activity-dates/csv');
test('CSV has one column of codes; leading zeroes, BOM, quotes and row numbers are kept',()=>{
 const rows=parseCourseCsv('\uFEFFOrgUnitCode\r\n"00123"\r\n9524\r\n9524\r\n\r\nextra,column\r\n'+'x'.repeat(51)+'\r\n');
 assert.deepEqual(rows.map(r=>[r.row,r.orgUnitCode,r.status]),[[2,'00123','pending'],[3,'9524','pending'],[4,'9524','duplicate'],[5,'','ignored'],[6,'','invalid'],[7,'x'.repeat(51),'invalid']]);
 assert.equal(rows[2].duplicateOf,3);
});
test('CSV rejects other headers, bad quoting, empty input and limits',()=>{
 for(const csv of ['','code\nA','OrgUnitId,OrgUnitCode\n1,','OrgUnitCode\n"bad','OrgUnitCode\n','OrgUnitCode\n'+Array.from({length:10001},(_,i)=>i+1).join('\n'),'x'.repeat(5*1024*1024+1)])assert.throws(()=>parseCourseCsv(csv),{code:'INVALID_CSV'});
});
test('accepts 10,000 different courses',()=>{const rows=parseCourseCsv('OrgUnitCode\n'+Array.from({length:10000},(_,i)=>i+1).join('\n'));assert.equal(rows.length,10000);assert.ok(rows.every(r=>r.status==='pending'));});
