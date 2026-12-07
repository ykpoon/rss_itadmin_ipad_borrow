-- Install after schedule-suspension.sql. Existing bookings are left untouched.
begin;
set local lock_timeout = '5s';

create or replace function ipad_date_rules.lock_inventory()
returns trigger language plpgsql set search_path = '' as $$
begin
  -- Use the same transaction lock as the existing cancellation/suspension RPCs.
  -- Acquire it before taking row locks, including when writing through REST.
  perform pg_catalog.pg_advisory_xact_lock(80422026,3);
  return null;
end
$$;

create or replace function ipad_date_rules.remaining_stock(p_date date,p_lesson integer,p_device text)
returns bigint language sql volatile set search_path = '' as $$
  select coalesce(
    (select a.available_qty from public.daily_adjustments a where a.date=p_date and a.device_type=p_device),
    (select r.total_qty from public.resources r where r.name=p_device),0
  ) - coalesce((
    select sum(b.quantity) from public.bookings b
    where b.date=p_date and b.lesson=p_lesson and b.device_type=p_device
      and b.status not in ('waiting','returned')
  ),0)
$$;

create or replace function ipad_date_rules.promote_waitlist(p_date date,p_lesson integer,p_device text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  v_spare bigint;
  v_waiter public.bookings%rowtype;
  v_promoted integer;
  v_count integer := 0;
  v_quantity bigint := 0;
  v_note text;
begin
  if p_date<ipad_date_rules.school_today() then
    return jsonb_build_object('promoted_count',0,'promoted_quantity',0);
  end if;

  perform pg_catalog.pg_advisory_xact_lock(80422026,3);
  v_spare := ipad_date_rules.remaining_stock(p_date,p_lesson,p_device);
  if v_spare>0 then
    for v_waiter in
      select b.* from public.bookings b
      where b.date=p_date and b.lesson=p_lesson and b.device_type=p_device and b.status='waiting'
        and not exists (
          select 1 from public.teachers t where t.name=b.teacher_name and t.is_suspended
            and (t.suspended_from is null or b.date>=t.suspended_from)
            and (t.suspended_until is null or b.date<=t.suspended_until)
        )
      order by b.created_at,b.id for update
    loop
      exit when v_spare<=0;
      v_promoted := least(v_spare,v_waiter.quantity)::integer;
      v_note := btrim(replace(coalesce(v_waiter.remarks,''),'[候補]',''));
      if v_promoted=v_waiter.quantity then
        update public.bookings set status='pending',remarks=btrim('[候補成功] '||v_note)
          where id=v_waiter.id;
      else
        -- Keep the original waiting ID, so equal timestamps cannot reorder the queue.
        update public.bookings set quantity=v_waiter.quantity-v_promoted where id=v_waiter.id;
        insert into public.bookings(date,lesson,slot,teacher_name,device_type,quantity,room,subject,class,status,remarks,user_email,usage_type,created_at)
          values(v_waiter.date,v_waiter.lesson,v_waiter.slot,v_waiter.teacher_name,v_waiter.device_type,v_promoted,
            v_waiter.room,v_waiter.subject,v_waiter.class,'pending',btrim('[候補成功] '||v_note),
            v_waiter.user_email,v_waiter.usage_type,v_waiter.created_at);
      end if;
      v_count := v_count+1;
      v_quantity := v_quantity+v_promoted;
      v_spare := v_spare-v_promoted;
    end loop;
  end if;
  return jsonb_build_object('promoted_count',v_count,'promoted_quantity',v_quantity);
end
$$;

create or replace function ipad_date_rules.promote_after_reduction()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform ipad_date_rules.promote_waitlist(old.date,old.lesson,old.device_type);
  return null;
end
$$;

create or replace function ipad_date_rules.promote_after_stock_increase()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_slot record;
begin
  -- Daily overrides keep the same effective stock when the school total changes.
  for v_slot in
    select distinct b.date,b.lesson from public.bookings b
    where b.date>=ipad_date_rules.school_today() and b.device_type=new.name and b.status='waiting'
      and not exists(select 1 from public.daily_adjustments a where a.date=b.date and a.device_type=b.device_type)
  loop
    perform ipad_date_rules.promote_waitlist(v_slot.date,v_slot.lesson,new.name);
  end loop;
  return null;
end
$$;

create or replace function ipad_date_rules.promote_after_daily_stock_increase()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_increased_slots record;
begin
  -- For a removed override, compare the restored default to the old override.
  -- For an added override, compare it to the former default. Editing the date
  -- or device behaves like removing one override and adding the other.
  for v_increased_slots in
    with old_override as (
      select old.date as date,old.device_type as device_type,old.available_qty as qty where tg_op<>'INSERT'
    ), new_override as (
      select new.date as date,new.device_type as device_type,new.available_qty as qty where tg_op<>'DELETE'
    ), changes as (
      select date,device_type,o.qty as old_qty,n.qty as new_qty
      from old_override o full join new_override n using(date,device_type)
    )
    select distinct b.date,b.device_type,b.lesson from changes c
      left join public.resources r on r.name=c.device_type
      join public.bookings b on b.date=c.date and b.device_type=c.device_type and b.status='waiting'
    where c.date>=ipad_date_rules.school_today()
      and coalesce(c.new_qty,r.total_qty,0)>coalesce(c.old_qty,r.total_qty,0)
  loop
    perform ipad_date_rules.promote_waitlist(v_increased_slots.date,v_increased_slots.lesson,v_increased_slots.device_type);
  end loop;
  return null;
end
$$;

create or replace function ipad_date_rules.guard_booking_stock()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_extra integer;
begin
  if new.status in ('waiting','returned') or new.date<ipad_date_rules.school_today() then return new; end if;
  v_extra := new.quantity;
  if tg_op='UPDATE' and (new.date,new.lesson,new.device_type)=(old.date,old.lesson,old.device_type)
    and old.status not in ('waiting','returned') then
    v_extra := new.quantity-old.quantity;
  end if;
  -- Browser calculations can go stale while a reduction or a stock increase is
  -- allocating devices. Verify new demand under the shared lock on the server.
  if v_extra>0 and v_extra>ipad_date_rules.remaining_stock(new.date,new.lesson,new.device_type) then
    raise exception '可借數量已更新，請重新核對剩餘數量後再提交。' using errcode='23514';
  end if;
  return new;
end
$$;

revoke all on function ipad_date_rules.lock_inventory(),
  ipad_date_rules.remaining_stock(date,integer,text),
  ipad_date_rules.promote_waitlist(date,integer,text),
  ipad_date_rules.promote_after_reduction(),
  ipad_date_rules.promote_after_stock_increase(),
  ipad_date_rules.promote_after_daily_stock_increase(),
  ipad_date_rules.guard_booking_stock() from public,anon,authenticated;

create or replace trigger ipad_inventory_lock before insert or update or delete on public.bookings
  for each statement execute function ipad_date_rules.lock_inventory();
create or replace trigger ipad_inventory_lock before insert or update or delete on public.resources
  for each statement execute function ipad_date_rules.lock_inventory();
create or replace trigger ipad_inventory_lock before insert or update or delete on public.daily_adjustments
  for each statement execute function ipad_date_rules.lock_inventory();

-- This BEFORE ROW trigger runs after the existing authorization/date guard.
create or replace trigger ipad_inventory_write_guard before insert or update on public.bookings
  for each row execute function ipad_date_rules.guard_booking_stock();

create or replace trigger ipad_promote_after_reduction after update of quantity on public.bookings
  for each row when (
    new.quantity<old.quantity and old.status not in ('waiting','returned') and new.status not in ('waiting','returned')
    and (new.date,new.lesson,new.device_type)=(old.date,old.lesson,old.device_type)
  ) execute function ipad_date_rules.promote_after_reduction();

create or replace trigger ipad_promote_after_stock_increase after update of total_qty on public.resources
  for each row when (new.total_qty>old.total_qty) execute function ipad_date_rules.promote_after_stock_increase();

create or replace trigger ipad_promote_after_daily_stock_increase after insert or update or delete on public.daily_adjustments
  for each row execute function ipad_date_rules.promote_after_daily_stock_increase();
commit;
