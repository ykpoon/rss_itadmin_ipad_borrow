-- Add the read-only report, then provision its viewer separately.
begin;
set local lock_timeout = '5s';

create table ipad_date_rules.future_booking_viewers (
  email text primary key check (email<>'' and email=lower(btrim(email)))
);
alter table ipad_date_rules.future_booking_viewers enable row level security;
revoke all on table ipad_date_rules.future_booking_viewers from public,anon,authenticated;
grant select on table ipad_date_rules.future_booking_viewers to authenticated;
create policy future_booking_viewers_self on ipad_date_rules.future_booking_viewers for select to authenticated
  using (email=(select lower(btrim(auth.jwt()->>'email'))));

create function public.ipad_can_view_future_bookings_v1()
returns boolean language sql stable security invoker set search_path='' as $$
  select ipad_date_rules.is_admin()
    and not coalesce(auth.jwt()->>'is_anonymous'='true',false)
    and exists (select 1 from ipad_date_rules.future_booking_viewers v where v.email=lower(btrim(auth.jwt()->>'email')))
$$;
revoke all on function public.ipad_can_view_future_bookings_v1() from public,anon,authenticated;
grant execute on function public.ipad_can_view_future_bookings_v1() to authenticated;

create function public.ipad_list_future_bookings_v1()
returns table (id uuid,date date,lesson integer,teacher_name text,class text,subject text,room text,
  device_type text,quantity integer,status text)
language sql stable security invoker set search_path='' as $$
  select b.id,b.date,b.lesson::integer,b.teacher_name::text,b.class::text,b.subject::text,b.room::text,
    b.device_type::text,b.quantity::integer,b.status::text
  from public.bookings b
  where (select public.ipad_can_view_future_bookings_v1()) and b.date>=date '2027-01-01'
$$;
revoke all on function public.ipad_list_future_bookings_v1() from public,anon,authenticated;
grant execute on function public.ipad_list_future_bookings_v1() to authenticated;

notify pgrst, 'reload schema';
commit;
