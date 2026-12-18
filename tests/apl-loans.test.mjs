import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {PGlite}=await import(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const user={sub:'00000000-0000-4000-8000-000000000001',email:'monday@example.invalid'};

test('recurring APL reservations use the school calendar, stock and existing booking rules',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 const asTeacher=(sql,args=[])=>db.transaction(async tx=>{
  await tx.exec('set local role authenticated');
  await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(user)]);
  return tx.query(sql,args);
 });
 const atDate=date=>db.exec(`create or replace function ipad_date_rules.school_today() returns date
  language sql stable set search_path='' as $$select date '${date}'$$`);
 const run=async()=>(await db.query('select ipad_date_rules.ensure_apl_loans() as result')).rows[0].result;
 const apl=async date=>(await db.query(`select id,lesson,teacher_name,quantity,status,class,room,user_email,usage_type,remarks
  from bookings where date=$1 and device_type='iPad' and subject='APL' order by lesson,status`,[date])).rows;
 await db.exec(read('./fixtures/date-rules-schema.sql'));
 await db.exec(`insert into resources(name,total_qty) values('iPad',131),('Mobile',55);
  insert into teachers(name,email) values('Monday Teacher','${user.email}'),('Friday Teacher','friday@example.invalid'),('Other Teacher','other@example.invalid');
  grant select on admins,resources,daily_adjustments to authenticated;`);
 for(const file of ['booking-date-rules','activate-booking-date-rules','close-same-day-edits','rolling-booking-window','schedule-suspension','automatic-waitlist-promotion'])
  await db.exec(read(`../database/${file}.sql`));
 await atDate('2026-12-09');
 await db.exec(`insert into bookings(date,lesson,teacher_name,device_type,quantity,room,subject,class,status)
  select date '2026-12-11',l,'Friday Teacher','iPad',25,'4A','APL','4A','pending' from generate_series(5,7) l
  union all select date '2026-12-14',l,'Other Teacher','iPad',24,'5A','APL','5A','pending' from (values (5),(7)) s(l);
  insert into daily_adjustments(date,device_type,available_qty) values('2026-12-18','iPad',110);
  insert into bookings(date,lesson,teacher_name,device_type,quantity,room,subject,class,status,remarks)
  values ('2026-12-18',6,'Other Teacher','iPad',100,'Hall','Math','4B','pending',null),
         ('2026-12-18',6,'Other Teacher','iPad',8,'Hall','Math','4C','waiting','[候補]');`);
 const previousFriday=await apl('2026-12-11'),previousMonday=await apl('2026-12-14');
 await db.exec(read('../database/recurring-apl-loans.sql'));
 await db.exec(read('../database/apl-calendar-2026-27.sql'));
 await db.exec(`insert into ipad_date_rules.apl_loan_rules(iso_weekday,teacher_id,class,starts_on,calendar_through)
  select v.weekday,t.id,v.class,date '2026-12-09',date '2027-08-31'
  from (values (1,'Monday Teacher','5A'),(5,'Friday Teacher','4A')) v(weekday,name,class) join teachers t on t.name=v.name;
  update teachers set is_suspended=true,suspended_from='2027-01-08',suspended_until='2027-01-08' where name='Friday Teacher';`);

 await t.test('retains existing APL slots and fills the missing period under the designated teacher',async()=>{
  const initialRun=await run();
  assert.ok(initialRun.processed_slots>100);
  assert.equal(initialRun.waiting_added,18);
  assert.deepEqual(await apl('2026-12-11'),previousFriday);
  const monday=await apl('2026-12-14');
  assert.deepEqual(monday.filter(b=>b.lesson!==6),previousMonday);
  const booking=monday.find(b=>b.lesson===6);
  assert.deepEqual([booking.teacher_name,booking.class,booking.room,booking.user_email,booking.usage_type,booking.status,booking.quantity],
   ['Monday Teacher','5A','5A',user.email,'interactive','pending',20]);
  const friday=await apl('2026-12-18');
  assert.deepEqual(friday.map(b=>[b.lesson,b.status,b.quantity]),[[5,'pending',20],[6,'pending',2],[6,'waiting',18],[7,'pending',20]]);
  assert.deepEqual((await db.query("select quantity,status from bookings where date='2026-12-18' and lesson=6 and class='4C'")).rows,[{quantity:8,status:'waiting'}]);
  assert.equal((await db.query("select count(*)::int as count from bookings where device_type='Mobile'")).rows[0].count,0);
 });

 await t.test('skips the actual holiday dates and does not reinstate intentional edits or cancellations',async()=>{
  for(const d of ['2026-12-21','2026-12-25','2026-12-28','2027-01-01','2027-01-11','2027-08-30','2027-09-03'])assert.deepEqual(await apl(d),[]);
  const {id}= (await apl('2026-12-14')).find(b=>b.lesson===6);
  await asTeacher('update bookings set quantity=16 where id=$1',[id]);
  assert.deepEqual(await run(),{processed_slots:0,pending_added:0,waiting_added:0});
  assert.equal((await apl('2026-12-14')).find(b=>b.id===id).quantity,16);
  await asTeacher('select public.ipad_cancel_booking_before_day_v1($1)',[id]);
  await run();
  assert.equal((await apl('2026-12-14')).some(b=>b.lesson===6),false);
 });

 await t.test('prebooks beyond the rolling window and only extends when the school calendar is confirmed',async()=>{
  assert.equal((await db.query('select ipad_date_rules.last_booking_date()::text as opens_through')).rows[0].opens_through,'2026-12-31');
  await assert.rejects(()=>asTeacher('select ipad_date_rules.ensure_apl_loans()'),/permission denied/);
  await assert.rejects(()=>asTeacher('select * from ipad_date_rules.apl_loan_rules'),/permission denied/);
  await assert.rejects(()=>asTeacher(`insert into bookings(date,lesson,teacher_name,device_type,quantity,room,subject,class,user_email)
    values('2027-01-04',5,'Monday Teacher','iPad',1,'5B','Math','5B','${user.email}')`),/暫未開放/);
  assert.deepEqual((await apl('2027-01-04')).map(b=>[b.lesson,b.quantity]),[[5,20],[6,20],[7,20]]);
  assert.deepEqual((await apl('2027-07-09')).map(b=>[b.lesson,b.quantity,b.class]),[[5,20,'4A'],[6,20,'4A'],[7,20,'4A']]);
  assert.deepEqual((await apl('2027-07-12')).map(b=>[b.lesson,b.quantity,b.class]),[[5,20,'5A'],[6,20,'5A'],[7,20,'5A']]);
  assert.deepEqual(await apl('2027-01-08'),[]);
  await atDate('2027-08-25');
  assert.deepEqual(await run(),{processed_slots:0,pending_added:0,waiting_added:0});
  assert.deepEqual(await apl('2027-09-03'),[]);
  await db.exec("update ipad_date_rules.apl_loan_rules set calendar_through='2027-09-03' where iso_weekday=5");
  assert.deepEqual(await run(),{processed_slots:3,pending_added:60,waiting_added:0});
  assert.deepEqual((await apl('2027-09-03')).map(b=>[b.lesson,b.quantity]),[[5,20],[6,20],[7,20]]);
 });
});
