-- Install after recurring-apl-loans.sql, using the database owner.
begin;
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;

-- Run every six hours (02:00, 08:00, 14:00 and 20:00 in Hong Kong with GMT cron).
select cron.schedule('ipad-weekly-apl-loans','0 */6 * * *',
  'select ipad_date_rules.ensure_apl_loans();');
commit;
