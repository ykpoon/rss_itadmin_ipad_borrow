-- Install after automatic-waitlist-promotion.sql. Provision the viewer separately.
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

-- These restrictions also apply to the older, permissive booking SELECT policies.
-- Guests keep normal public availability; the private helper is not callable by guests.
create policy bookings_guest_view_window on public.bookings as restrictive for select to anon
  using (date<=(select greatest(date '2026-12-31',(pg_catalog.statement_timestamp() at time zone 'Asia/Hong_Kong')::date+14)));
create policy bookings_signed_in_view_window on public.bookings as restrictive for select to authenticated
  using (
    date<=(select ipad_date_rules.last_booking_date())
    or (select public.ipad_can_view_future_bookings_v1())
    or ((select auth.uid()) is not null
      and not (select coalesce(auth.jwt()->>'is_anonymous'='true',false))
      and lower(btrim(user_email))=(select nullif(lower(btrim(auth.jwt()->>'email')),'')))
  );

-- Unopened bookings remain cancellable by their owners. Run promotion internally
-- so that the caller's narrower view cannot hide other people on the waitlist.
create function ipad_date_rules.cancel_unopened_booking_v1(p_booking_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_booking public.bookings%rowtype;
  v_email text := nullif(lower(btrim(auth.jwt()->>'email')),'');
  v_admin boolean := ipad_date_rules.is_admin();
  v_promoted jsonb := '{"promoted_count":0}'::jsonb;
begin
  if auth.uid() is null or v_email is null or coalesce(auth.jwt()->>'is_anonymous'='true',false) then
    raise exception '請先登入學校帳號。' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(80422026,3);
  select * into v_booking from public.bookings
    where id=p_booking_id and date>ipad_date_rules.last_booking_date() for update;
  if not found then raise exception '預約不存在或已被取消。' using errcode='P0002'; end if;
  -- Explicitly revalidate the signed-in caller because this function can see
  -- the whole queue. Never accept a caller-supplied email or date.
  if lower(btrim(v_booking.user_email)) is distinct from v_email and not v_admin then
    raise exception '預約不存在或已被取消。' using errcode='P0002';
  end if;
  if v_admin and lower(btrim(v_booking.user_email)) is distinct from v_email then
    if not exists (select 1 from ipad_date_rules.future_booking_viewers where email=v_email) then
      raise exception '預約不存在或已被取消。' using errcode='P0002';
    end if;
  end if;
  if not v_admin then
    if not exists(select 1 from public.teachers t where t.name=v_booking.teacher_name and lower(btrim(t.email))=v_email) then
      raise exception '不能取消其他老師的借用記錄。' using errcode='42501';
    end if;
    if v_booking.date<=ipad_date_rules.school_today() or v_booking.status not in ('pending','waiting') then
      raise exception '此預約不能自行取消，請聯絡管理員。' using errcode='42501';
    end if;
  end if;
  delete from public.bookings where id=v_booking.id;
  if v_booking.status not in ('waiting','returned') then
    v_promoted := ipad_date_rules.promote_waitlist(v_booking.date,v_booking.lesson,v_booking.device_type);
  end if;
  return jsonb_build_object('cancelled_id',v_booking.id,'promoted_count',(v_promoted->>'promoted_count')::integer);
end
$$;
revoke all on function ipad_date_rules.cancel_unopened_booking_v1(uuid) from public,anon,authenticated;
grant execute on function ipad_date_rules.cancel_unopened_booking_v1(uuid) to authenticated;

-- Preserve the original cancellation implementation for open slots.
alter function public.ipad_cancel_booking_before_day_v1(uuid) rename to cancel_booking_open_window_v1;
alter function public.cancel_booking_open_window_v1(uuid) set schema ipad_date_rules;
create function public.ipad_cancel_booking_before_day_v1(p_booking_id uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
begin
  if exists (select 1 from public.bookings b where b.id=p_booking_id and b.date>ipad_date_rules.last_booking_date()) then
    return ipad_date_rules.cancel_unopened_booking_v1(p_booking_id);
  end if;
  return ipad_date_rules.cancel_booking_open_window_v1(p_booking_id);
end
$$;
revoke all on function public.ipad_cancel_booking_before_day_v1(uuid) from public,anon,authenticated;
grant execute on function public.ipad_cancel_booking_before_day_v1(uuid) to authenticated;
notify pgrst, 'reload schema';
commit;
