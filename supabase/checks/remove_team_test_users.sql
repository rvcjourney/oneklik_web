-- remove_team_test_users.sql
--
-- NOT a migration. One-off cleanup of nine internal test accounts, requested
-- 2026-10-21:
--   demo@gmail.com, demo.motm@gmail.com,
--   ramvish958@gmail.com, ramvish9923@gmail.com, ramvish023@gmail.com,
--   naitik2109@gmail.com (never confirmed), naitik2734@gmail.com,
--   naitikp2109@gmail.com, naitikpatel.codes@gmail.com
--
-- !! This also deletes their PAYMENTS and GST INVOICES. That was a deliberate
-- decision (internal test payments; invoice-number gaps accepted). Invoices
-- removed: INV-2026-000007, 000013, 000014, 000015, 000017, 000018, 000019,
-- 000020. The preview below lists them so you can see exactly what goes.
--
-- Same approach as remove_qa_test_users.sql: deleting the auth user cascades
-- to profiles and every per-user table. credit_ledger's append-only trigger
-- would block that, so it is disabled for this transaction only (ALTER TABLE
-- keeps an exclusive lock on credit_ledger until COMMIT). Payments, invoices,
-- subscriptions and periods also reference each other without cascades; those
-- NO ACTION checks run at the end of the single DELETE statement, by which
-- time all of them are gone together. If anything does block it, the whole
-- transaction rolls back and nothing is deleted.
--
-- Targets are exact email addresses. The guard aborts unless exactly these
-- nine accounts exist and none is recorded as the admin behind another
-- account's moderation/credit action.
--
-- Run the whole file at once in the Supabase SQL editor.

begin;

create temp table team_targets on commit drop as
select u.id, u.email
from auth.users u
where u.email in (
  'demo@gmail.com',
  'demo.motm@gmail.com',
  'ramvish958@gmail.com',
  'ramvish9923@gmail.com',
  'ramvish023@gmail.com',
  'naitik2109@gmail.com',
  'naitik2734@gmail.com',
  'naitikp2109@gmail.com',
  'naitikpatel.codes@gmail.com'
);

-- Preview: what each account takes with it.
select t.email,
       (select count(*) from enrichment_runs r where r.user_id = t.id) as runs,
       (select count(*) from lists l where l.user_id = t.id) as lists,
       (select count(*) from payments p where p.user_id = t.id) as payments,
       (select string_agg(i.invoice_number, ', ' order by i.invoice_number)
          from invoices i where i.user_id = t.id) as invoices
from team_targets t
order by t.email;

do $$
declare
  n int;
begin
  select count(*) into n from team_targets;
  if n <> 9 then
    raise exception 'expected 9 accounts, found % — aborting, nothing deleted', n;
  end if;

  select (select count(*) from profiles where status_updated_by in (select id from team_targets))
       + (select count(*) from moderation_actions where acted_by in (select id from team_targets))
       + (select count(*) from admin_credit_adjustments where acted_by in (select id from team_targets))
       + (select count(*) from flagged_accounts where reviewed_by in (select id from team_targets))
    into n;
  if n > 0 then
    raise exception 'these accounts are referenced as the admin on % other record(s) — aborting', n;
  end if;
end $$;

alter table credit_ledger disable trigger credit_ledger_no_delete;

delete from auth.users where id in (select id from team_targets);

alter table credit_ledger enable trigger credit_ledger_no_delete;

-- Postconditions: all nine gone, their invoices gone, trigger back on ('O').
select count(*) as remaining_accounts
from auth.users
where email in (
  'demo@gmail.com',
  'demo.motm@gmail.com',
  'ramvish958@gmail.com',
  'ramvish9923@gmail.com',
  'ramvish023@gmail.com',
  'naitik2109@gmail.com',
  'naitik2734@gmail.com',
  'naitikp2109@gmail.com',
  'naitikpatel.codes@gmail.com'
);

select tgname, tgenabled
from pg_trigger
where tgrelid = 'credit_ledger'::regclass and not tgisinternal;

commit;
