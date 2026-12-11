-- Install after booking-date-rules.sql for ipad_date_rules.is_admin().
begin;
set local lock_timeout = '5s';

create table public.teacher_admin_messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null default auth.uid(),
  sender_email text not null default lower(btrim(auth.jwt()->>'email')),
  subject text not null check (char_length(subject)<=80 and subject ~ '[^[:space:]]'),
  body text not null check (char_length(body)<=2000 and body ~ '[^[:space:]]'),
  created_at timestamptz not null default now(),
  is_read boolean not null default false
);

create index teacher_admin_messages_sender_idx on public.teacher_admin_messages(sender_id,created_at desc,id desc);
create index teacher_admin_messages_newest_idx on public.teacher_admin_messages(created_at desc,id desc);
create index teacher_admin_messages_unread_idx on public.teacher_admin_messages(created_at desc,id desc) where not is_read;

alter table public.teacher_admin_messages enable row level security;
revoke all on table public.teacher_admin_messages from public,anon,authenticated;
grant select on table public.teacher_admin_messages to authenticated;
grant insert(subject,body),update(is_read) on table public.teacher_admin_messages to authenticated;

create policy teacher_admin_messages_select on public.teacher_admin_messages for select to authenticated
  using (sender_id=(select auth.uid()) or (select ipad_date_rules.is_admin()));

create policy teacher_admin_messages_insert on public.teacher_admin_messages for insert to authenticated
  with check (
    sender_id=(select auth.uid())
    and sender_email=(select lower(btrim(auth.jwt()->>'email')))
    and not (select coalesce(auth.jwt()->>'is_anonymous','false')='true')
    and not is_read
    and ((select ipad_date_rules.is_admin()) or (
      sender_email ~ '^[^@[:space:]]+@hkrsstpss[.]edu[.]hk$'
      and exists (select 1 from public.teachers t where lower(btrim(t.email))=sender_email)
    ))
  );

create policy teacher_admin_messages_read on public.teacher_admin_messages for update to authenticated
  using ((select ipad_date_rules.is_admin()))
  with check ((select ipad_date_rules.is_admin()) and is_read);

notify pgrst, 'reload schema';
commit;
