-- Install after automatic-waitlist-promotion.sql. Rules are configured separately.
begin;
set local lock_timeout = '5s';

create table if not exists ipad_date_rules.apl_loan_rules (
  iso_weekday smallint primary key check (iso_weekday between 1 and 7),
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  class text not null,
  starts_on date not null,
  calendar_through date not null check (calendar_through>=starts_on),
  enabled boolean not null default true
);

create table if not exists ipad_date_rules.apl_loan_exceptions (
  booking_date date primary key,
  reason text not null
);

-- Independent of booking IDs so an intentional edit or cancellation is respected.
create table if not exists ipad_date_rules.apl_loan_history (
  booking_date date not null,
  lesson integer not null check (lesson between 5 and 7),
  class text not null,
  existing_quantity bigint not null,
  pending_added integer not null,
  waiting_added integer not null,
  primary key (booking_date,lesson)
);

alter table ipad_date_rules.apl_loan_rules enable row level security;
alter table ipad_date_rules.apl_loan_exceptions enable row level security;
alter table ipad_date_rules.apl_loan_history enable row level security;
revoke all on ipad_date_rules.apl_loan_rules,ipad_date_rules.apl_loan_exceptions,
  ipad_date_rules.apl_loan_history from public,anon,authenticated;

create or replace function ipad_date_rules.ensure_apl_loans()
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_today date := ipad_date_rules.school_today();
  v_through date;
  v_slot record;
  v_existing bigint;
  v_older_waiting bigint;
  v_needed integer;
  v_pending integer;
  v_processed integer := 0;
  v_pending_added integer := 0;
  v_waiting_added integer := 0;
begin
  perform pg_catalog.pg_advisory_xact_lock(80422026,3);

  -- Prebook all remaining APL lessons on the confirmed school calendar. Each
  -- rule still stops at its own calendar_through; the public window is separate.
  select coalesce(max(r.calendar_through),v_today) into v_through
  from ipad_date_rules.apl_loan_rules r where r.enabled;

  for v_slot in
    select d.booking_date,l.lesson,r.class,t.name as teacher_name,t.email
    from pg_catalog.generate_series(1,v_through-v_today) as n(day_offset)
    cross join lateral (select v_today+n.day_offset as booking_date) d
    join ipad_date_rules.apl_loan_rules r
      on r.iso_weekday=extract(isodow from d.booking_date) and r.enabled
      and d.booking_date between r.starts_on and r.calendar_through
    join public.teachers t on t.id=r.teacher_id
    cross join pg_catalog.generate_series(5,7) as l(lesson)
    where not exists(select 1 from ipad_date_rules.apl_loan_exceptions e where e.booking_date=d.booking_date)
      and not exists(select 1 from ipad_date_rules.apl_loan_history h where h.booking_date=d.booking_date and h.lesson=l.lesson)
      and not (t.is_suspended is true and (t.suspended_from is null or t.suspended_from<=d.booking_date)
        and (t.suspended_until is null or t.suspended_until>=d.booking_date))
    order by d.booking_date,l.lesson
  loop
    -- A manually booked APL lesson for this class already counts, even if it
    -- was booked by another teacher. Leave those reservations intact.
    select coalesce(sum(b.quantity) filter (where b.class=v_slot.class and upper(btrim(b.subject))='APL'
      and b.status in ('pending','borrowed','waiting')),0),
      coalesce(sum(b.quantity) filter (where b.status='waiting'),0)
    into v_existing,v_older_waiting
    from public.bookings b where b.date=v_slot.booking_date and b.lesson=v_slot.lesson and b.device_type='iPad';

    v_needed := greatest(0,20-v_existing)::integer;
    v_pending := least(v_needed,greatest(0,ipad_date_rules.remaining_stock(v_slot.booking_date,v_slot.lesson,'iPad')-v_older_waiting))::integer;
    insert into public.bookings(date,lesson,teacher_name,device_type,quantity,room,subject,class,status,remarks,user_email,usage_type)
    select v_slot.booking_date,v_slot.lesson,v_slot.teacher_name,'iPad',p.qty,v_slot.class,'APL',v_slot.class,
      p.status,p.note,v_slot.email,'interactive'
    from (values (v_pending,'pending','APL 固定預留'),
      (v_needed-v_pending,'waiting','[候補] APL 固定預留')) p(qty,status,note)
    where p.qty>0;

    insert into ipad_date_rules.apl_loan_history(booking_date,lesson,class,existing_quantity,pending_added,waiting_added)
    values(v_slot.booking_date,v_slot.lesson,v_slot.class,v_existing,v_pending,v_needed-v_pending);
    v_processed := v_processed+1;
    v_pending_added := v_pending_added+v_pending;
    v_waiting_added := v_waiting_added+v_needed-v_pending;
  end loop;

  return jsonb_build_object('processed_slots',v_processed,'pending_added',v_pending_added,'waiting_added',v_waiting_added);
end
$$;

revoke all on function ipad_date_rules.ensure_apl_loans() from public,anon,authenticated;
commit;
