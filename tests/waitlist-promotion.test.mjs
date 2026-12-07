import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {PGlite}=await import(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const teacher={sub:'00000000-0000-4000-8000-000000000001',email:'teacher@example.invalid'};
const admin={sub:'00000000-0000-4000-8000-000000000002',email:'admin@example.invalid'};
const other={sub:'00000000-0000-4000-8000-000000000003',email:'other@example.invalid'};

test('existing queues and automatic stock release in an isolated PostgreSQL database',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 const as=(user,sql,args=[])=>db.transaction(async tx=>{
  await tx.exec('set local role '+(user?'authenticated':'anon'));
  await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(user||{})]);
  return tx.query(sql,args);
 });
 const book=async ({date='2026-12-08',lesson=6,device='iPad',quantity,status='pending',name='Teacher',group='1A',order=1,time='2026-11-30T05:00:00Z'}={})=>{
  const id=`00000001-0000-4000-8000-${String(order).padStart(12,'0')}`;
  await db.query(`insert into bookings(id,date,lesson,slot,teacher_name,device_type,quantity,room,subject,class,status,remarks,user_email,usage_type,created_at)
    values($1,$2,$3,1,$4,$5,$6,'Hall','Math',$7,$8,$9,$10,'basic',$11)`,
   [id,date,lesson,name,device,quantity,group,status,status==='waiting'?'[候補] sample detail':'existing detail',name==='Teacher'?teacher.email:other.email,time]);
  return id;
 };
 const wait=(quantity,group,order,overrides={})=>book({quantity,group,order,status:'waiting',name:'Other',...overrides});
 const rows=async (date='2026-12-08',device='iPad',lesson=6)=>(await db.query(`select id,status,quantity,class,slot,room,subject,teacher_name,user_email,usage_type,created_at,remarks from bookings
  where date=$1 and device_type=$2 and lesson=$3 order by created_at,id`,[date,device,lesson])).rows;
 const sum=(rows,status)=>rows.filter(b=>b.status===status).reduce((n,b)=>n+b.quantity,0);
 const promote=async (device='iPad',date='2026-12-08',lesson=6)=>(await db.query('select ipad_date_rules.promote_waitlist($1,$2,$3) as result',[date,lesson,device])).rows[0].result;

 await db.exec(read('./fixtures/date-rules-schema.sql'));
 await db.exec(`insert into teachers(name,email) values('Teacher','${teacher.email}'),('Other','${other.email}'),('Suspended','suspended@example.invalid');
  insert into admins(email) values('${admin.email}'); insert into resources(name,total_qty) values('iPad',131),('Mobile',55);
  grant select on admins,resources,daily_adjustments to authenticated;
  grant update on resources to authenticated;
  grant insert,update,delete on daily_adjustments to authenticated;
  alter table resources enable row level security; alter table daily_adjustments enable row level security;
  create policy public_stock on resources for select to authenticated using(true);
  create policy public_daily on daily_adjustments for select to authenticated using(true);
  create policy admin_stock on resources for update to authenticated using(auth.jwt()->>'email'='${admin.email}');
  create policy admin_daily on daily_adjustments for all to authenticated using(auth.jwt()->>'email'='${admin.email}');`);
 for(const file of ['booking-date-rules','activate-booking-date-rules','close-same-day-edits','rolling-booking-window','schedule-suspension'])
  await db.exec(read(`../database/${file}.sql`));
 await db.exec("create or replace function ipad_date_rules.school_today() returns date language sql stable set search_path='' as $$select date '2026-12-07'$$");

 await book({quantity:66});
 for(const [i,[quantity,group]] of [[29,'2D'],[15,'3B'],[20,'3C'],[20,'3D'],[31,'4A']].entries())await wait(quantity,group,i+2);
 await book({quantity:30,device:'Mobile',order:10});
 await wait(20,'6C',11,{device:'Mobile'});
 await wait(20,'6D',12,{device:'Mobile'});
 const before=[...await rows(),...await rows('2026-12-08','Mobile')];
 await db.exec(read('../database/automatic-waitlist-promotion.sql'));
 assert.deepEqual([...await rows(),...await rows('2026-12-08','Mobile')],before);

 await t.test('repairs only the selected slot, splits the last allocation and is safe to retry',async()=>{
  const [ipad,mobile]=await Promise.all([promote('iPad'),promote('Mobile')]);
  assert.deepEqual(ipad,{promoted_count:4,promoted_quantity:65});
  assert.deepEqual(mobile,{promoted_count:2,promoted_quantity:25});
  const result=await rows(),phones=await rows('2026-12-08','Mobile');
  assert.deepEqual(result.filter(b=>b.remarks.startsWith('[候補成功]')).map(b=>[b.class,b.quantity]),[['2D',29],['3B',15],['3C',20],['3D',1]]);
  assert.deepEqual(result.filter(b=>b.status==='waiting').map(b=>[b.class,b.quantity]),[['3D',19],['4A',31]]);
  assert.deepEqual(phones.filter(b=>b.status==='pending').map(b=>[b.class,b.quantity]),[['1A',30],['6C',20],['6D',5]]);
  assert.deepEqual(phones.filter(b=>b.status==='waiting').map(b=>[b.class,b.quantity]),[['6D',15]]);
  const original=before.find(b=>b.class==='3D'),partial=result.filter(b=>b.class==='3D');
  assert.equal(partial.find(b=>b.status==='waiting').id,original.id);
  for(const row of partial)for(const k of ['class','slot','room','subject','teacher_name','user_email','usage_type','created_at'])assert.deepEqual(row[k],original[k]);
  assert.deepEqual(await promote(),{promoted_count:0,promoted_quantity:0});
 });

 await t.test('authorized reductions allocate in FIFO order, including a tied timestamp after splitting',async()=>{
  const date='2026-12-10',owner=await book({date,quantity:131,order:20});
  await wait(4,'First',21,{date});
  const second=await wait(8,'Second',22,{date});
  await wait(8,'Third',23,{date});
  await wait(10,'Other lesson',24,{date,lesson:5});
  await assert.rejects(()=>as(other,'update bookings set quantity=121 where id=$1',[owner]),/其他老師/);
  await assert.rejects(()=>as(null,'update bookings set quantity=121 where id=$1',[owner]),/請先登入/);
  for(const user of [teacher,admin,null])await assert.rejects(()=>as(user,"select ipad_date_rules.promote_waitlist('2026-12-10',6,'iPad')"),/permission denied/);
  await as(teacher,'update bookings set quantity=121 where id=$1',[owner]);
  assert.deepEqual((await rows(date)).filter(b=>b.status==='waiting').map(b=>[b.class,b.quantity]),[['Second',2],['Third',8]]);
  await as(teacher,'update bookings set quantity=118 where id=$1',[owner]);
  const after=await rows(date);
  assert.equal(after.find(b=>b.id===second).status,'pending');
  assert.equal(after.find(b=>b.status==='waiting').class,'Third');
  assert.equal(after.find(b=>b.status==='waiting').quantity,7);
  assert.equal(sum(after,'pending'),131);
  assert.equal(sum(await rows(date,'iPad',5),'waiting'),10);
  await assert.rejects(()=>as(teacher,'update bookings set quantity=120 where id=$1',[owner]),/可借數量已更新/);
  await assert.rejects(()=>book({date,quantity:1,order:25}),/可借數量已更新/);
 });

 await t.test('higher default stock fills eligible slots without changing overrides, past dates or other devices',async()=>{
  const date='2026-12-13',past='2026-12-06',override='2026-12-14';
  await db.query("update teachers set is_suspended=true,suspended_from='2026-12-13' where name='Suspended'");
  await db.query("insert into daily_adjustments(date,device_type,available_qty) values($1,'iPad',120)",[override]);
  await book({date,quantity:131,order:30});await wait(9,'Suspended',31,{date,name:'Suspended'});await wait(17,'Eligible',32,{date});
  await book({date:override,quantity:120,order:33});await wait(22,'Override',34,{date:override});
  await book({date:past,quantity:131,order:35});await wait(14,'Past',36,{date:past});
  await book({date,quantity:55,order:37,device:'Mobile'});await wait(12,'Mobile',38,{date,device:'Mobile'});
  assert.equal((await as(teacher,"update resources set total_qty=149 where name='iPad'")).affectedRows,0);
  await assert.rejects(()=>as(teacher,"insert into daily_adjustments(date,device_type,available_qty) values('2026-12-13','iPad',999)"),/row-level security/);
  await as(admin,"update resources set total_qty=141 where name='iPad'");
  const result=await rows(date);
  assert.equal(sum(result,'pending'),141);
  assert.equal(result.find(b=>b.class==='Suspended').status,'waiting');
  assert.equal(result.find(b=>b.class==='Eligible'&&b.status==='waiting').quantity,7);
  assert.equal(sum(await rows(override),'waiting'),22);
  assert.equal(sum(await rows(past),'waiting'),14);
  assert.equal(sum(await rows(date,'Mobile'),'waiting'),12);
 });

 await t.test('daily override increases, upserts and removal use effective stock per device and lesson',async()=>{
  const date='2026-12-15',override='2026-12-14';
  for(const lesson of [5,6]){
   await book({date,lesson,quantity:141,order:40+lesson});
   await wait(8,'Added override',50+lesson,{date,lesson});
  }
  const adjust=(d,qty)=>as(admin,`insert into daily_adjustments(date,device_type,available_qty) values($1,'iPad',$2)
   on conflict(date,device_type) do update set available_qty=excluded.available_qty`,[d,qty]);
  await adjust(date,144);
  assert.equal(sum(await rows(date),'waiting'),5);
  assert.equal(sum(await rows(date,'iPad',5),'waiting'),5);
  await adjust(date,140);
  assert.equal(sum(await rows(date),'pending'),144);
  assert.equal(sum(await rows(date),'waiting'),5);
  await adjust(override,125);
  assert.equal(sum(await rows(override),'pending'),125);
  assert.equal(sum(await rows(override),'waiting'),17);
  await as(admin,"delete from daily_adjustments where date=$1 and device_type='iPad'",[override]);
  assert.equal(sum(await rows(override),'pending'),141);
  assert.equal(sum(await rows(override),'waiting'),1);
 });

 await t.test('same-day teacher deadline still applies and existing cancellation can promote',async()=>{
  const date='2026-12-07',same=await book({date,quantity:141,order:60});
  await wait(8,'Same day',61,{date});
  await assert.rejects(()=>as(teacher,'update bookings set quantity=135 where id=$1',[same]),/已過修改及取消期限/);
  await as(admin,'update bookings set quantity=135 where id=$1',[same]);
  assert.equal(sum(await rows(date),'waiting'),2);
  const next='2026-12-16',cancelled=await book({date:next,quantity:141,order:62});
  await wait(5,'Cancellation',63,{date:next});
  const {rows:receipt}=await as(teacher,'select public.ipad_cancel_booking_before_day_v1($1) as result',[cancelled]);
  assert.equal(receipt[0].result.promoted_count,1);
  assert.equal(sum(await rows(next),'pending'),5);
 });
});
