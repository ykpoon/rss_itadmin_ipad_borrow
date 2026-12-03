import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
const source=fs.readFileSync(new URL('../booking-enhancements.js',import.meta.url),'utf8');
const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Hong_Kong',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const entry=(overrides={})=>({date:today(),lesson:2,teacher_name:'Teacher A',device_type:'iPad',quantity:30,class:'1A',subject:'中文',room:'圖書館',usage_type:'basic',remarks:'原有備註',...overrides});
function harness({hostname='localhost',role='teacher',bookings=[]}={}){
 const db={bookings:structuredClone(bookings),teachers:[{name:'Teacher A',email:'teacher@example.invalid'},{name:'Teacher A alias',email:'teacher@example.invalid'},{name:'Teacher B',email:'other@example.invalid'}],admins:[{email:'admin@example.invalid'}],resources:[{name:'iPad',total_qty:2}],daily_adjustments:[]};
 const writes=[],alerts=[],state={role,dropResponse:false};
 const users={teacher:{id:'t',email:'teacher@example.invalid'},admin:{id:'a',email:'admin@example.invalid'},other:{id:'o',email:'other@example.invalid'},outsider:{id:'x',email:'unknown@example.invalid'}};
 function from(table){
  let operation='select',payload,filters=[],offset=0,end=Infinity,single=false;
  const q={select(){return q},order(){return q},range(a,b){offset=a;end=b;return q},eq(k,v){filters.push(r=>r[k]===v);return q},gte(k,v){filters.push(r=>r[k]>=v);return q},lte(k,v){filters.push(r=>r[k]<=v);return q},in(k,vs){filters.push(r=>vs.includes(r[k]));return q},single(){single=true;return q},insert(p){operation='insert';payload=p;return q},update(p){operation='update';payload=p;return q},delete(){operation='delete';return q},then(resolve,reject){
   try{
    const match=r=>filters.every(f=>f(r));let data=db[table].filter(match);
    if(operation==='insert'){data=payload.map(b=>({...b,id:b.id||randomUUID(),created_at:new Date().toISOString()}));db[table].push(...data)}
    if(operation==='update')data.forEach(r=>Object.assign(r,payload));
    if(operation==='delete')db[table]=db[table].filter(r=>!match(r));
    if(operation!=='select')writes.push({table,operation,rows:structuredClone(data)});
    if(operation==='insert'&&state.dropResponse){state.dropResponse=false;return Promise.resolve({data:null,error:Error('response lost')}).then(resolve,reject)}
    data=structuredClone(data.slice(offset,end+1));return Promise.resolve({data:single?data[0]:data,error:null}).then(resolve,reject);
   }catch(e){return Promise.reject(e).then(resolve,reject)}
  }};return q;
 }
 const storage=new Map();const context={document:{getElementById:()=>null,addEventListener:()=>{}},location:{hostname},sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},crypto:{randomUUID},Intl,Date,console,alert:m=>alerts.push(m),_supabase:{auth:{getUser:async()=>({data:{user:users[state.role]},error:null})},from,rpc:async(name,args)=>{writes.push({operation:"rpc",name,args});return {data:{cancelled_id:args.p_booking_id,promoted_count:0},error:null}}}};
 context.window=context;context.schoolDates={format:v=>v};vm.runInNewContext(fs.readFileSync(new URL('../booking-date-rules.js',import.meta.url),'utf8'),context);vm.runInNewContext(source,context);
 return {api:context.bookingEnhancements,db,writes,alerts,state,context};
}

test('formal batches allow real quantities on production and contain no test tags',async()=>{
 const h=harness({hostname:'rss-itadmin-ipad-borrow.vercel.app'});h.db.resources[0].total_qty=150;
 const rows=await h.api.submitEntries([entry(),entry({lesson:4})]);
 assert.equal(rows.length,2);assert.ok(rows.every(b=>b.quantity===30&&b.status==='pending'&&b.remarks==='原有備註'));
 assert.equal(h.writes.length,1);assert.ok(rows.every(b=>b.id));
});
test('30 requested with 26 available writes 26 pending and 4 waiting together',async()=>{
 const h=harness({bookings:[{...entry({teacher_name:'Teacher B',class:'2A',quantity:24}),id:'real',status:'pending'}]});h.db.resources[0].total_qty=50;
 const rows=await h.api.submitEntries([entry()]);
 assert.deepEqual(Array.from(rows,b=>[b.status,b.quantity,b.remarks]),[['pending',26,'原有備註'],['waiting',4,'[候補] 原有備註']]);
 assert.notEqual(rows[0].id,rows[1].id);assert.equal(h.writes.length,1);assert.equal(h.db.bookings[0].quantity,24);
 for(const row of rows)assert.equal(row.usage_type,'basic');
 await assert.rejects(()=>h.api.submitEntries([entry()]),/已有相同/);
});
test('a batch honors per-date stock, zero availability and earlier waiters',async()=>{
 const h=harness({bookings:[{...entry({teacher_name:'Teacher B',quantity:50}),id:'old',status:'returned'},{...entry({teacher_name:'Teacher B',quantity:3}),id:'queued',status:'waiting'},{...entry({teacher_name:'Teacher B',lesson:3,quantity:20}),id:'full',status:'pending'}]});h.db.resources[0].total_qty=150;h.db.daily_adjustments.push({date:today(),device_type:'iPad',available_qty:20});
 const rows=await h.api.submitEntries([entry(),entry({lesson:3}),entry({lesson:4,quantity:15})]);
 assert.deepEqual(Array.from(rows,b=>[b.lesson,b.status,b.quantity]),[[2,'pending',17],[2,'waiting',13],[3,'waiting',30],[4,'pending',15]]);assert.equal(h.writes.length,1);
});
test('different classes in the same batch do not over-allocate the same slot',async()=>{
 const h=harness({role:'admin'});h.db.resources[0].total_qty=50;
 const rows=await h.api.submitEntries([entry(),entry({class:'2B'})]);
 assert.deepEqual(Array.from(rows,b=>[b.class,b.status,b.quantity]),[['1A','pending',30],['2B','pending',20],['2B','waiting',10]]);
});
test('lost response retry reuses primary keys and does not duplicate a committed batch',async()=>{
 const h=harness();h.db.resources[0].total_qty=26;h.state.dropResponse=true;const items=[entry(),entry({lesson:4})];
 await assert.rejects(()=>h.api.submitEntries(items),/response lost/);
 h.db.resources[0].total_qty=150;
 const retry=await h.api.submitEntries(items);assert.equal(h.db.bookings.length,4);assert.equal(h.writes.length,1);
 assert.deepEqual(Array.from(retry,b=>[b.id,b.status,b.quantity]),h.db.bookings.map(b=>[b.id,b.status,b.quantity]));
});
test('partial receipt after a lost response stops retry rather than adding more rows',async()=>{
 const h=harness();h.db.resources[0].total_qty=26;h.state.dropResponse=true;const items=[entry()];
 await assert.rejects(()=>h.api.submitEntries(items));h.db.bookings.pop();
 await assert.rejects(()=>h.api.submitEntries(items),/部分已提交/);assert.equal(h.writes.length,1);
});
test('duplicate in the second slot blocks the entire batch before an insert',async()=>{
 const old={...entry(),id:'duplicate',status:'pending'};const h=harness({bookings:[old]});
 await assert.rejects(()=>h.api.submitEntries([entry({lesson:1}),entry()]),/整批未有新增/);
 assert.equal(h.writes.length,0);assert.deepEqual(h.db.bookings,[old]);
});
test('dates, positive integers, required fields and teacher identity are checked',async()=>{
 const h=harness();
 for(const values of [{quantity:0},{quantity:1.5},{quantity:2147483648},{teacher_name:'Teacher B'},{date:'2099-02-30'},{date:'2020-01-01'},{lesson:8},{room:''},{usage_type:''}])await assert.rejects(()=>h.api.submitEntries([entry(values)]));
 assert.equal(h.writes.length,0);
});
test('suspension at any batch date blocks all entries; admin delegation is retained',async()=>{
 const h=harness();h.db.teachers[0].is_suspended=true;h.db.teachers[0].suspended_until='2099-01-01';
 await assert.rejects(()=>h.api.submitEntries([entry(),entry({lesson:4})]),/停借期/);assert.equal(h.writes.length,0);
 h.state.role='admin';const rows=await h.api.submitEntries([entry()]);assert.equal(rows[0].user_email,'admin@example.invalid');
});
test('personal summary includes aliases, delegated records and history, excluding others',async()=>{
 const h=harness({bookings:[{...entry(),id:'own',status:'returned'},{...entry({teacher_name:'Teacher A alias'}),id:'delegate',user_email:'admin@example.invalid'},{...entry({teacher_name:'Teacher B'}),id:'other',user_email:'teacher@example.invalid'}]});
 assert.deepEqual(Array.from(await h.api.loadMine(),r=>r.id),['own','delegate']);h.state.role='admin';assert.equal((await h.api.loadMine()).length,0);
});
test('unlisted accounts cannot submit or retrieve a personal summary',async()=>{
 const h=harness({role:'outsider'});await assert.rejects(()=>h.api.submitEntries([entry()]),/教師名單/);await assert.rejects(()=>h.api.loadMine(),/教師名單/);assert.equal(h.writes.length,0);
});
test('teachers cannot operate another teacher booking, even if they submitted it',async()=>{
 const h=harness({bookings:[{...entry({teacher_name:'Teacher B'}),id:'other',user_email:'teacher@example.invalid'}]});
 await assert.rejects(()=>h.api.checkedBooking('other'),/其他老師/);
});
test('pickup/return requires admin and valid transitions; repeat does not add a write',async()=>{
 const h=harness({bookings:[{...entry({quantity:1}),id:'test',status:'pending'}]});
 await assert.rejects(()=>h.api.setStatus('test','borrowed'),/管理員/);h.state.role='admin';
 await assert.rejects(()=>h.api.setStatus('test','returned'),/先標記已取/);
 await h.api.setStatus('test','borrowed');await h.api.setStatus('test','borrowed');assert.equal(h.writes.length,1);
 await h.api.setStatus('test','returned');await assert.rejects(()=>h.api.setStatus('test','borrowed'),/只有待取/);
});
test('admin cannot manually pick up a waiting reservation without sufficient stock',async()=>{
 const h=harness({role:'admin',bookings:[{...entry(),id:'wait',status:'waiting'},{...entry({teacher_name:'Teacher B',quantity:40}),id:'pending',status:'pending'}]});h.db.resources[0].total_qty=50;
 await assert.rejects(()=>h.api.setStatus('wait','borrowed'),/庫存不足/);assert.equal(h.writes.length,0);
});

function fixClock(h,instant){h.context.Date=class extends Date{constructor(...args){super(...(args.length?args:[instant]))}}}
test('future suspension keeps today and after-period bookings available; a blocked batch remains atomic',async()=>{
 const h=harness();fixClock(h,'2026-12-03T05:00:00Z');
 Object.assign(h.db.teachers[0],{is_suspended:true,suspended_from:'2026-12-04',suspended_until:'2026-12-07'});
 assert.equal(h.context.bookingDateRules.suspensionStatus(h.db.teachers[0]),'已排定停借');
 await h.api.submitEntries([entry({date:'2026-12-03'}),entry({date:'2026-12-08'})]);
 await assert.rejects(()=>h.api.submitEntries([entry({date:'2026-12-03',lesson:4}),entry({date:'2026-12-04'})]),/停借期/);
 assert.equal(h.writes.length,1);
 fixClock(h,'2026-12-03T16:00:00Z');assert.equal(h.context.bookingDateRules.suspensionStatus(h.db.teachers[0]),'暫停借用中');
 fixClock(h,'2026-12-07T16:00:00Z');assert.equal(h.context.bookingDateRules.suspensionStatus(h.db.teachers[0]),'正常');
});
test('14-day limit opens on the Hong Kong date, keeps December open and rejects an early batch atomically',async()=>{
 const h=harness();h.db.resources[0].total_qty=150;
 fixClock(h,'2026-12-17T15:59:59Z');
 await h.api.submitEntries([entry({date:'2026-12-31'})]);assert.equal(h.writes.length,1);
 for(const entries of [[entry({date:'2027-01-01'})],[entry({date:'2026-12-31',lesson:4}),entry({date:'2027-01-01'})]])await assert.rejects(()=>h.api.submitEntries(entries),/暫未開放/);
 assert.equal(h.writes.length,1);
 fixClock(h,'2026-12-17T16:00:00Z');
 assert.equal(h.context.bookingDateRules.maxDate,'2027-01-01');
 await assert.rejects(()=>h.api.submitEntries([entry({date:'2027-01-01'}),entry({date:'2027-01-02'})]),/暫未開放/);
 assert.equal(h.writes.length,1);
 await h.api.submitEntries([entry({date:'2027-01-01'})]);
 fixClock(h,'2026-12-18T16:00:00Z');h.state.role='admin';
 await h.api.submitEntries([entry({date:'2027-01-02'})]);
 await assert.rejects(()=>h.api.submitEntries([entry({date:'2027-01-03'})]),/暫未開放/);
 assert.equal(h.writes.length,3);
 fixClock(h,'2027-02-15T04:00:00Z');
 assert.equal(h.context.bookingDateRules.maxDate,'2027-03-01');
 assert.equal(h.context.bookingDateRules.openingDate('2027-03-01'),'2027-02-15');
});
test('teacher cancellation checked before RPC; admin may handle same-day and past',async()=>{
 const tomorrow=new Date(today()+'T12:00:00Z');tomorrow.setUTCDate(tomorrow.getUTCDate()+1);
 const rows=[{...entry(),id:'same',status:'pending'},{...entry({date:'2026-01-01'}),id:'past',status:'pending'},{...entry({date:tomorrow.toISOString().slice(0,10)}),id:'future',status:'waiting'}];
 const h=harness({bookings:rows});
 for(const id of ['same','past'])await assert.rejects(()=>h.api.cancelBooking(id),/前一天/);assert.equal(h.writes.length,0);
 await h.api.cancelBooking('future');assert.equal(h.writes[0].name,'ipad_cancel_booking_before_day_v1');
 h.state.role='admin';for(const id of ['same','past'])await h.api.cancelBooking(id);assert.equal(h.writes.length,3);
});
test('school day follows Hong Kong midnight independently of browser timezone',()=>{
 const h=harness();const NativeDate=Date;
 h.context.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:['2026-12-30T15:59:59Z']))}};
 assert.equal(h.context.bookingDateRules.today(),'2026-12-30');
 h.context.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:['2026-12-30T16:00:00Z']))}};
 assert.equal(h.context.bookingDateRules.today(),'2026-12-31');
 assert.equal(h.context.bookingDateRules.canCancel({date:'2026-12-31',status:'pending'}),false);
});
