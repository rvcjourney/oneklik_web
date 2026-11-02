-- remove_qa_test_users.sql
--
-- NOT a migration. One-off cleanup of the four automated QA/test accounts:
--   qa-concurrency-fixture@model-one.test   (concurrency test fixture)
--   qa-bootstrap-oauth@model-one.test       (signup bootstrap test, OAuth)
--   qa-bootstrap-pw@model-one.test          (signup bootstrap test, password)
--   support-matrix-1785002990528@example.invalid  (support verification matrix)
--
-- Same approach as remove_matrix_test_user.sql: deleting an auth user
-- cascades auth.users -> profiles -> wallet, ledger, runs, results, lists,
-- tickets, billing rows. credit_ledger's append-only trigger would block that
-- cascade, so it is disabled for this transaction only. ALTER TABLE holds an
-- exclusive lock on credit_ledger until COMMIT, so no other session can write
-- or delete ledger rows while the trigger is off.
--
-- Targets are exact email addresses, never a pattern. The guard block aborts
-- the whole transaction (nothing deleted, trigger untouched) unless exactly
-- these four accounts exist, none has payments or invoices, and none is
-- recorded as the admin behind another account's moderation/credit action
-- (those columns don't cascade).
--
-- Run the whole file at once in the Supabase SQL editor.

begin;

create temp table qa_targets on commit drop as
select u.id, u.email
from auth.users
where u.email in (
  'qa-concurrency-fixture@model-one.test',
  'qa-bootstrap-oauth@model-one.test',
  'qa-bootstrap-pw@model-one.test',
  'support-matrix-1785002990528@example.invalid'
);

-- Preview what is about to go.
select t.email,
       (select count(*) from enrichment_runs r where r.user_id = t.id) as runs,
       (select count(*) from credit_ledger l where l.user_id = t.id) as ledger_rows,
       (select count(*) from lists l where l.user_id = t.id) as lists
from qa_targets t
order by t.email;

do $$
declare
  n int;
begin
  select count(*) into n from qa_targets;
  if n <> 4 then
    raise exception 'expected 4 QA accounts, found % — aborting, nothing deleted', n;
  end if;

  select count(*) into n from payments where user_id in (select id from qa_targets);
  if n > 0 then
    raise exception '% payment row(s) belong to these accounts — aborting', n;
  end if;

  select count(*) into n from invoices where user_id in (select id from qa_targets);
  if n > 0 then
    raise exception '% invoice row(s) belong to these accounts — aborting', n;
  end if;

  select (select count(*) from profiles where status_updated_by in (select id from qa_targets))
       + (select count(*) from moderation_actions where acted_by in (select id from qa_targets))
       + (select count(*) from admin_credit_adjustments where acted_by in (select id from qa_targets))
       + (select count(*) from flagged_accounts where reviewed_by in (select id from qa_targets))
    into n;
  if n > 0 then
    raise exception 'these accounts are referenced as the admin on % other record(s) — aborting', n;
  end if;
end $$;

alter table credit_ledger disable trigger credit_ledger_no_delete;

delete from auth.users where id in (select id from qa_targets);

alter table credit_ledger enable trigger credit_ledger_no_delete;

-- Postconditions: all four gone, and the trigger is back on ('O' = enabled).
select count(*) as remaining_qa_accounts
from auth.users
where email in (
  'qa-concurrency-fixture@model-one.test',
  'qa-bootstrap-oauth@model-one.test',
  'qa-bootstrap-pw@model-one.test',
  'support-matrix-1785002990528@example.invalid'
);

select tgname, tgenabled
from pg_trigger
where tgrelid = 'credit_ledger'::regclass and not tgisinternal;

commit;
