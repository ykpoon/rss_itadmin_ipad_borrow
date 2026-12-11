import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const {PGlite}=await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const user=(n,email)=>({sub:`00000000-0000-4000-a000-${String(n).padStart(12,'0')}`,email});
const teacher=user(1,'TeacherA@hkrsstpss.edu.hk');
const colleague=user(2,'teacherb@hkrsstpss.edu.hk');
const admin=user(3,'admin@hkrsstpss.edu.hk');
const unlisted=user(4,'unlisted@hkrsstpss.edu.hk');
const outsider=user(5,'outside@example.invalid');

test('teacher-to-admin mailbox enforces access at the database',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(read('./fixtures/date-rules-schema.sql'));
 await db.exec(`grant select on public.admins to authenticated; alter table public.admins enable row level security;
  create policy signed_in_admin_lookup on public.admins for select to authenticated using (true);
  alter default privileges in schema public grant all on tables to anon,authenticated;`);
 for(const [i,person] of [teacher,colleague,outsider].entries())
  await db.query('insert into public.teachers(name,email) values($1,$2)',[`Teacher ${i}`,person.email.toLowerCase()]);
 await db.query('insert into public.admins(email) values($1)',[admin.email]);
 await db.exec(read('../database/booking-date-rules.sql'));
 await db.exec(read('../database/teacher-admin-messages.sql'));

 const as=(who,sql,args=[])=>db.transaction(async tx=>{
  await tx.exec(`set local role ${who?'authenticated':'anon'}`);
  await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(who||{})]);
  return tx.query(sql,args);
 });
 const create=(who,subject,body)=>as(who,'insert into public.teacher_admin_messages(subject,body) values($1,$2) returning *',[subject,body]);
 const readMessages=who=>as(who,'select * from public.teacher_admin_messages order by subject');
 const setRead=(who,id,isRead=true)=>as(who,'update public.teacher_admin_messages set is_read=$2 where id=$1 returning id',[id,isRead]);

 await t.test('signed-in teachers create their own private messages and admins see both',async()=>{
  const first=(await create(teacher,'A booking question','First line\nSecond line')).rows[0];
  const second=(await create(colleague,'B other question','Message to admin')).rows[0];
  assert.equal(first.sender_id,teacher.sub);
  assert.equal(first.sender_email,teacher.email.toLowerCase());
  assert.equal(first.is_read,false);
  assert.equal(first.body,'First line\nSecond line');
  assert.deepEqual((await readMessages(teacher)).rows.map(r=>r.id),[first.id]);
  assert.deepEqual((await readMessages(colleague)).rows.map(r=>r.id),[second.id]);
  assert.deepEqual((await readMessages(admin)).rows.map(r=>r.id),[first.id,second.id]);
  assert.deepEqual((await readMessages(unlisted)).rows,[]);
  assert.deepEqual((await readMessages(outsider)).rows,[]);
  await assert.rejects(()=>readMessages(null),/permission denied/);
 });

 await t.test('unregistered, external and anonymous accounts cannot send; defaults cannot be supplied by a caller',async()=>{
  for(const who of [unlisted,outsider,{...teacher,is_anonymous:true}])await assert.rejects(()=>create(who,'Title','Value'),/row-level security/);
  await assert.rejects(()=>create(null,'Title','Value'),/permission denied/);
  await assert.rejects(()=>as(teacher,'insert into public.teacher_admin_messages(subject,body,sender_id) values($1,$2,$3)',['Title','Value',colleague.sub]),/permission denied/);
  await assert.rejects(()=>as(teacher,"insert into public.teacher_admin_messages(subject,body,is_read) values('Title','Value',true)"),/permission denied/);
  for(const [subject,body] of [['\t\n','x'],['x','  '],['字'.repeat(81),'x'],['x','字'.repeat(2001)]]){
   await assert.rejects(()=>create(teacher,subject,body),/check constraint/);
  }
 });

 await t.test('only admins can mark read and nobody via the website may edit or delete the contents',async()=>{
  const original=(await readMessages(teacher)).rows[0];
  assert.deepEqual((await setRead(teacher,original.id)).rows,[]);
  assert.deepEqual((await setRead(colleague,original.id)).rows,[]);
  assert.equal((await readMessages(teacher)).rows[0].is_read,false);
  assert.deepEqual((await setRead(admin,original.id)).rows,[{id:original.id}]);
  await assert.rejects(()=>setRead(admin,original.id,false),/row-level security/);
  await assert.rejects(()=>as(admin,"update public.teacher_admin_messages set body='edited' where id=$1",[original.id]),/permission denied/);
  await assert.rejects(()=>as(admin,'delete from public.teacher_admin_messages where id=$1',[original.id]),/permission denied/);
  assert.deepEqual((await readMessages(teacher)).rows,[{...original,is_read:true}]);
 });
});
