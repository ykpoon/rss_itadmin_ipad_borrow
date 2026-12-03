-- Schedule suspensions without modifying any existing rows.
begin;
alter table public.teachers add column if not exists suspended_from date;
alter table public.teachers add constraint teachers_suspension_date_order
  check (suspended_from is null or suspended_until is null or suspended_from<=suspended_until);

create or replace function ipad_date_rules.guard_booking_write()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  v_admin boolean;
  v_email text;
begin
  -- Maintenance through the SQL editor/service role is separate from browser requests.
  if current_user not in ('anon','authenticated') then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  if auth.uid() is null then raise exception '請先登入學校帳號。' using errcode='42501'; end if;
  -- Only the guarded, transactional cancellation RPC sets this local transaction context.
  if coalesce(pg_catalog.current_setting('ipad_date_rules.cancel_context',true),'')='cancel_v1' then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  if tg_op='DELETE' then
    raise exception '取消流程已更新，請重新整理頁面後再取消；借用當日不可自行取消。' using errcode='42501';
  end if;
  v_admin := ipad_date_rules.is_admin();
  v_email := lower(btrim(coalesce(auth.jwt()->>'email','')));
  if tg_op='INSERT' then
    if new.date > ipad_date_rules.last_booking_date() then
      raise exception '此借用日期暫未開放。2027 年起，最早可於借用日前 14 天預約（香港時間）。' using errcode='23514';
    end if;
    if not v_admin and new.date < ipad_date_rules.school_today() then
      raise exception '不能新增過去日期的借用。' using errcode='23514';
    end if;
    if not v_admin and (lower(btrim(coalesce(new.user_email,'')))<>v_email or not exists(
      select 1 from public.teachers t where t.name=new.teacher_name and lower(btrim(coalesce(t.email,'')))=v_email
    )) then raise exception '借用老師身份不符。' using errcode='42501'; end if;
  else
    -- Existing records outside the window remain manageable without expanding demand.
    if new.date > ipad_date_rules.last_booking_date() and
       (new.date is distinct from old.date or new.quantity > old.quantity) then
      raise exception '此借用日期暫未開放，不能移入或增加數量。2027 年起，最早可於借用日前 14 天預約（香港時間）。' using errcode='23514';
    end if;
    if not v_admin then
      if not exists(select 1 from public.teachers t where t.name=old.teacher_name and lower(btrim(coalesce(t.email,'')))=v_email) then
        raise exception '不能操作其他老師的借用記錄。' using errcode='42501';
      end if;
      if new.date is distinct from old.date or new.lesson is distinct from old.lesson
         or new.teacher_name is distinct from old.teacher_name or new.device_type is distinct from old.device_type
         or new.user_email is distinct from old.user_email or new.status is distinct from old.status then
        raise exception '此操作須由管理員處理。' using errcode='42501';
      end if;
      if old.date <= ipad_date_rules.school_today() then
        raise exception '已過修改及取消期限，請聯絡管理員。' using errcode='42501';
      end if;
    end if;
  end if;
  if not v_admin and (tg_op='INSERT' or new.quantity > old.quantity) and exists (
    select 1 from public.teachers t
    where t.name=new.teacher_name and t.is_suspended
      and (t.suspended_from is null or new.date>=t.suspended_from)
      and (t.suspended_until is null or new.date<=t.suspended_until)
  ) then
    raise exception '此日期在停借期間，不能提交或增加借用數量。' using errcode='23514';
  end if;
  return new;
end
$$;

-- Marking the missed pickup, increasing the count and releasing bookings
-- succeed or roll back together. Use the cancellation RPC's existing lock.
create or replace function public.ipad_mark_missed_and_suspend_v1(p_booking_id uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  v_booking public.bookings%rowtype;
  v_teacher public.teachers%rowtype;
  v_today date := ipad_date_rules.school_today();
  v_day date := v_today;
  v_from date;
  v_until date;
  v_workdays integer := 0;
  v_count integer;
  v_cancel_id uuid;
  v_cancelled integer := 0;
begin
  if auth.uid() is null or not ipad_date_rules.is_admin() then
    raise exception '只有管理員可標記欠取。' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(80422026,3);
  select * into v_booking from public.bookings where id=p_booking_id for update;
  if not found or v_booking.status not in ('pending','borrowed') then
    raise exception '此預約已處理或不存在。' using errcode='P0002';
  end if;
  select * into v_teacher from public.teachers where name=v_booking.teacher_name for update;
  if not found then raise exception '找不到預約老師的資料。' using errcode='P0002'; end if;
  v_count := coalesce(v_teacher.missed_count,0)+1;
  update public.bookings set status='missed' where id=p_booking_id;

  if v_count>=2 then
    while v_workdays<2 loop
      v_day := v_day+1;
      if extract(isodow from v_day)<=5 then
        v_from := coalesce(v_from,v_day);
        v_until := v_day;
        v_workdays := v_workdays+1;
      end if;
    end loop;

    -- Preserve an existing effective start and any longer or indefinite stop.
    if v_teacher.is_suspended and (v_teacher.suspended_until is null or v_teacher.suspended_until>=v_today) then
      update public.teachers set missed_count=v_count,
        suspended_from=case when v_teacher.suspended_from is null then null else least(v_teacher.suspended_from,v_from) end,
        suspended_until=case when v_teacher.suspended_until is null then null else greatest(v_teacher.suspended_until,v_until) end
      where id=v_teacher.id;
    else
      update public.teachers set missed_count=v_count,is_suspended=true,suspended_from=v_from,suspended_until=v_until
      where id=v_teacher.id;
    end if;

    -- Remove this teacher's waiting records before releasing their reserved
    -- stock, so the released stock cannot be promoted back to them.
    for v_cancel_id in select id from public.bookings
      where teacher_name=v_teacher.name and date between v_from and v_until and status in ('pending','waiting')
      order by (status='waiting') desc,date,lesson,id
    loop
      perform public.ipad_cancel_booking_before_day_v1(v_cancel_id);
      v_cancelled := v_cancelled+1;
    end loop;
  else
    update public.teachers set missed_count=v_count where id=v_teacher.id;
  end if;

  return jsonb_build_object('missed_count',v_count,'auto_from',v_from,'auto_until',v_until,'cancelled_count',v_cancelled);
end
$$;
revoke all on function public.ipad_mark_missed_and_suspend_v1(uuid) from public,anon;
grant execute on function public.ipad_mark_missed_and_suspend_v1(uuid) to authenticated;
commit;
