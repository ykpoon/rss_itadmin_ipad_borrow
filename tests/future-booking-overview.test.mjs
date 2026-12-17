import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {PGlite}=await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const person=(n,email)=>({sub:`00000000-0000-4000-a001-${String(n).padStart(12,'0')}`,email});
const viewer=person(1,'Viewer@example.invalid');
const anotherAdmin=person(2,'other-admin@example.invalid');
const teacher=person(3,'teacher@example.invalid');

test('the future booking report checks the designated admin and leaves booking rules intact',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 const as=(user,sql,args=[])=>db.transaction(async tx=>{
  await tx.exec(`set local role ${user?'authenticated':'anon'}`);
  await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(user||{})]);
  return tx.query(sql,args);
 });
 const canView=async user=>(await as(user,'select public.ipad_can_view_future_bookings_v1() as ok')).rows[0].ok;
 const visible=async user=>(await as(user,'select date::text,subject from public.ipad_list_future_bookings_v1() order by date')).rows;
 await db.exec(read('./fixtures/date-rules-schema.sql'));
 await db.exec(`grant select on public.admins,public.resources,public.daily_adjustments to authenticated;
  insert into resources(name,total_qty) values('iPad',150);
  insert into admins(email) values('viewer@example.invalid'),('other-admin@example.invalid');
  insert into teachers(name,email) values('Teacher','teacher@example.invalid');`);
 for(const file of ['booking-date-rules','activate-booking-date-rules','close-same-day-edits','rolling-booking-window','schedule-suspension','automatic-waitlist-promotion'])
  await db.exec(read(`../database/${file}.sql`));
 await db.exec(`create or replace function ipad_date_rules.school_today() returns date language sql stable set search_path='' as $$select date '2026-12-17'$$;
  insert into public.bookings(date,lesson,subject,teacher_name,user_email,quantity,device_type,class,room)
  values ('2026-12-31',1,'December','Teacher','teacher@example.invalid',15,'iPad','4A','4A'),
         ('2027-01-04',2,'January','Teacher','teacher@example.invalid',35,'iPad','4A','4A'),
         ('2027-06-03',6,'June','Teacher','teacher@example.invalid',20,'iPad','4A','4A');`);
 const policyState=()=>db.query("select policyname,cmd,qual,with_check from pg_policies where schemaname='public' and tablename='bookings' order by policyname");
 const cancellationState=()=>db.query("select pg_get_functiondef('public.ipad_cancel_booking_before_day_v1(uuid)'::regprocedure) as definition");
 const before=await policyState(), oldCancel=await cancellationState();
 await db.exec(read('../database/future-booking-overview.sql'));
 await db.query('insert into ipad_date_rules.future_booking_viewers(email) values($1),($2)',[viewer.email.toLowerCase(),teacher.email]);

 await t.test('only the allowlisted admin can read the report; another admin and a non-admin are denied',async()=>{
  assert.equal(await canView(viewer),true);
  assert.equal(await canView(anotherAdmin),false);
  assert.equal(await canView(teacher),false);
  assert.equal(await canView({...viewer,is_anonymous:true}),false);
  assert.deepEqual(await visible(viewer),[{date:'2027-01-04',subject:'January'},{date:'2027-06-03',subject:'June'}]);
  assert.deepEqual(await visible(anotherAdmin),[]);
  assert.deepEqual(await visible(teacher),[]);
  await assert.rejects(()=>visible(null),/permission denied/);
  await assert.rejects(()=>as(anotherAdmin,'insert into ipad_date_rules.future_booking_viewers(email) values($1)',[anotherAdmin.email]),/permission denied/);
 });

 await t.test('the existing personal query, booking deadline and cancellation implementation are preserved',async()=>{
  assert.deepEqual((await policyState()).rows,before.rows);
  assert.deepEqual((await cancellationState()).rows,oldCancel.rows);
  assert.equal((await as(teacher,"select quantity from bookings where date='2027-01-04' and teacher_name='Teacher'")).rows[0].quantity,35);
  await assert.rejects(()=>as(viewer,`insert into public.bookings(date,lesson,subject,teacher_name,quantity,device_type,class,room)
    values('2027-01-05',2,'No early reservation','Teacher',1,'iPad','4A','4A')`),/暫未開放/);
 });

 await t.test('revoking the admin role stops access even if its allowlist entry remains',async()=>{
  await db.query('delete from public.admins where email=$1',[viewer.email.toLowerCase()]);
  assert.equal(await canView(viewer),false);
  assert.deepEqual(await visible(viewer),[]);
 });
});
