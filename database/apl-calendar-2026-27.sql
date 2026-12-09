-- Published school calendar: https://www.hkrsstpss.edu.hk/calendar/
-- Applies to automatic APL loans only, through the end of this school year.
begin;
with school_closures(first_day,last_day,reason) as (
  values
    (date '2026-12-21',date '2026-12-21','學校旅行'),
    (date '2026-12-23',date '2027-01-02','聖誕及新年假期'),
    (date '2027-01-11',date '2027-01-11','家長日補假'),
    (date '2027-02-01',date '2027-02-11','農曆新年假期'),
    (date '2027-03-24',date '2027-04-04','復活節假期'),
    (date '2027-04-05',date '2027-04-05','清明節假期'),
    (date '2027-04-16',date '2027-04-16','陸運會補假'),
    (date '2027-05-01',date '2027-05-01','勞動節'),
    (date '2027-05-13',date '2027-05-13','佛誕'),
    (date '2027-05-24',date '2027-05-24','畢業禮補假'),
    (date '2027-06-09',date '2027-06-09','端午節'),
    (date '2027-07-01',date '2027-07-01','香港特別行政區成立紀念日'),
    (date '2027-07-14',date '2027-08-31','暑假')
)
insert into ipad_date_rules.apl_loan_exceptions(booking_date,reason)
select first_day+n,reason from school_closures
cross join lateral pg_catalog.generate_series(0,last_day-first_day) days(n)
on conflict (booking_date) do nothing;
commit;
