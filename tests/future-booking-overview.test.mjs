import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {PGlite}=await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const person=(n,email)=>({sub:`00000000-0000-4000-a001-${String(n).padStart(12,'0')}`,email});
const viewer=person(1,'Viewer@example.invalid');
const anotherAdmin=person(2,'other-admin@example.invalid');
const teacherA=person(3,'teacher-a@example.invalid');
const teacherB=person(4,'teacher-b@example.invalid');

test('future booking access grants viewing without expanding the booking window',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 const at=date=>db.exec(`create or replace function ipad_date_rules.school_today() returns date
  language sql stable set search_path='' as $$select date '${date}'$$`);
 const as=(user,sql,args=[])=>db.transaction(async tx=>{
  await tx.exec(`set local role ${user?'authenticated':'anon'}`);
  await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(user||{})]);
  return tx.query(sql,args);
 });
 const canView=async user=>(await as(user,'select public.ipad_can_view_future_bookings_v1() as ok')).rows[0].ok;
 const visible=async user=>(await as(user,'select subject from bookings order by subject')).rows.map(row=>row.subject);
 const book=async (date,lesson,subject,name,email,qty,status='pending')=>(await db.query(`insert into public.bookings(date,lesson,subject,teacher_name,user_email,
  quantity,status,device_type,class,room) values($1,$2,$3,$4,$5,$6,$7,'iPad','4A','4A') returning id`,[date,lesson,subject,name,email,qty,status])).rows[0].id;
 const cancel=(user,id)=>as(user,'select public.ipad_cancel_booking_before_day_v1($1) as result',[id]);

 await db.exec(read('./fixtures/date-rules-schema.sql'));
 await db.exec("grant select on public.admins,public.resources,public.daily_adjustments to authenticated; insert into resources(name,total_qty) values('iPad',40)");
 for(const u of [viewer,anotherAdmin])await db.query('insert into admins(email) values($1)',[u.email.toLowerCase()]);
 for(const [name,user] of [['Teacher A',teacherA],['Teacher B',teacherB]])await db.query('insert into teachers(name,email) values($1,$2)',[name,user.email]);
 for(const file of ['booking-date-rules','activate-booking-date-rules','close-same-day-edits','rolling-booking-window','schedule-suspension','automatic-waitlist-promotion'])
  await db.exec(read(`../database/${file}.sql`));
 await at('2026-12-17');
 const open=await book('2026-12-31',1,'Open','Teacher B',teacherB.email,10);
 const early=await book('2027-01-04',2,'Early','Teacher A',teacherA.email,35);
 const distant=await book('2099-06-03',6,'Distant','Teacher B',teacherB.email,35);
 await db.exec(read('../database/future-booking-overview.sql'));
 await db.query('insert into ipad_date_rules.future_booking_viewers(email) values($1),($2)',[viewer.email.toLowerCase(),teacherA.email]);

 await t.test('only the allowlisted admin sees all dates; other teachers retain their own booked slots',async()=>{
  assert.equal(await canView(viewer),true);
  assert.equal(await canView(anotherAdmin),false);
  assert.equal(await canView(teacherA),false);
  assert.equal(await canView({...viewer,is_anonymous:true}),false);
  await assert.rejects(()=>canView(null),/permission denied/);
  assert.deepEqual(await visible(viewer),['Distant','Early','Open']);
  assert.deepEqual(await visible(anotherAdmin),['Open']);
  assert.deepEqual(await visible(teacherA),['Early','Open']);
  assert.deepEqual(await visible(teacherB),['Distant','Open']);
  assert.ok((await visible(null)).includes('Open'));
  assert.ok(!(await visible(null)).includes('Distant'));
  assert.equal((await as(anotherAdmin,'select * from bookings where id=$1',[distant])).rows.length,0);
  await assert.rejects(()=>as(anotherAdmin,'insert into ipad_date_rules.future_booking_viewers(email) values($1)',[anotherAdmin.email]),/permission denied/);
 });

 await t.test('read access leaves reservation rules in place and visibility expands at opening time',async()=>{
  await assert.rejects(()=>as(viewer,`insert into public.bookings(date,lesson,subject,teacher_name,user_email,quantity,device_type,class,room)
    values('2027-01-05',2,'No early reservation','Teacher A',$1,1,'iPad','4A','4A')`,[teacherA.email]),/暫未開放/);
  await assert.rejects(()=>as(viewer,'update public.bookings set quantity=36 where id=$1',[early]),/暫未開放/);
  await at('2026-12-21');
  assert.deepEqual(await visible(anotherAdmin),['Early','Open']);
  assert.deepEqual(await visible(teacherB),['Distant','Early','Open']);
  await at('2026-12-17');
 });

 await t.test('an owner can cancel an unopened booking and safely promote a hidden waiting row',async()=>{
  const toRelease=await book('2027-01-05',3,'To cancel','Teacher A',teacherA.email,20);
  await book('2027-01-05',3,'Confirmed','Teacher B',teacherB.email,20);
  const queued=await book('2027-01-05',3,'Queued','Teacher B',teacherB.email,10,'waiting');
  assert.equal((await as(teacherA,'select id from bookings where id=$1',[queued])).rows.length,0);
  await assert.rejects(()=>cancel(anotherAdmin,toRelease),/預約不存在/);
  await assert.rejects(()=>as(teacherB,'select ipad_date_rules.cancel_unopened_booking_v1($1)',[toRelease]),/預約不存在/);
  const receipt=(await cancel(teacherA,toRelease)).rows[0].result;
  assert.equal(receipt.promoted_count,1);
  assert.deepEqual((await db.query('select status from bookings where id=$1',[queued])).rows,[{status:'pending'}]);
  assert.deepEqual((await db.query('select id from bookings where id=$1',[toRelease])).rows,[]);
  assert.equal((await cancel(teacherB,open)).rows[0].result.cancelled_id,open);
 });

 await t.test('removing the admin role revokes the overview even if its allowlist row remains',async()=>{
  await db.query('delete from public.admins where email=$1',[viewer.email.toLowerCase()]);
  assert.equal(await canView(viewer),false);
  assert.deepEqual(await visible(viewer),[]);
 });
});
