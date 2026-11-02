-- 0025_admin_delete_user.sql
-- Reusable, guarded hard-delete of one user by email, for an operator in the
-- Supabase SQL editor:
--
--   select admin_delete_user('someone@example.com');
--   select admin_delete_user('someone@example.com', true);  -- also deletes payments/invoices
--
-- Generalises supabase/checks/remove_*_test_users.sql. Deleting the auth user
-- cascades auth.users -> profiles -> every per-user table. credit_ledger's
-- append-only trigger would block that cascade, so it is disabled around the
-- delete; ALTER TABLE holds an exclusive lock on credit_ledger until the
-- calling transaction ends, so nothing else can touch the ledger meanwhile.
-- The whole call is one statement: any exception rolls everything back,
-- including the trigger change.
--
-- Refuses (deletes nothing) when:
--   - no user has that email;
--   - the user is an admin (remove is_admin first);
--   - the user has payments or GST invoices and p_include_billing is false —
--     deleting them leaves gaps in the sequential invoice numbering, so that
--     has to be a deliberate second call;
--   - the user is recorded as the admin behind another account's moderation
--     or credit action (those columns don't cascade).
--
-- Callable only by the database owner (SQL editor). Execute is revoked from
-- every API role, so neither the app nor PostgREST can reach it.

begin;

create or replace function admin_delete_user(p_email text, p_include_billing boolean default false)
returns text
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_id uuid;
  v_email text;
  v_is_admin boolean;
  v_payments int;
  v_invoices text;
  v_refs int;
  v_runs int;
  v_lists int;
begin
  select id, email into v_id, v_email
  from auth.users
  where lower(email) = lower(trim(p_email));

  if v_id is null then
    raise exception 'No user with email "%" — nothing deleted', p_email;
  end if;

  select is_admin into v_is_admin from profiles where id = v_id;
  if coalesce(v_is_admin, false) then
    raise exception '% is an admin. Remove admin rights first (update profiles set is_admin = false ...). Nothing deleted.', v_email;
  end if;

  select count(*) into v_payments from payments where user_id = v_id;
  select string_agg(invoice_number, ', ' order by invoice_number) into v_invoices
  from invoices where user_id = v_id;

  if (v_payments > 0 or v_invoices is not null) and not p_include_billing then
    raise exception '% has % payment(s) and invoice(s): %. Deleting removes them and leaves gaps in GST invoice numbering. To confirm, run: select admin_delete_user(''%'', true);  Nothing deleted.',
      v_email, v_payments, coalesce(v_invoices, 'none'), v_email;
  end if;

  select (select count(*) from profiles where status_updated_by = v_id)
       + (select count(*) from moderation_actions where acted_by = v_id)
       + (select count(*) from admin_credit_adjustments where acted_by = v_id)
       + (select count(*) from flagged_accounts where reviewed_by = v_id)
    into v_refs;
  if v_refs > 0 then
    raise exception '% is recorded as the admin on % other record(s) — not deleting. Nothing deleted.', v_email, v_refs;
  end if;

  select count(*) into v_runs from enrichment_runs where user_id = v_id;
  select count(*) into v_lists from lists where user_id = v_id;

  alter table credit_ledger disable trigger credit_ledger_no_delete;
  delete from auth.users where id = v_id;
  alter table credit_ledger enable trigger credit_ledger_no_delete;

  return format('Deleted %s — runs: %s, lists: %s, payments: %s, invoices: %s',
    v_email, v_runs, v_lists, v_payments, coalesce(v_invoices, 'none'));
end;
$$;

revoke all on function admin_delete_user(text, boolean) from public;
revoke all on function admin_delete_user(text, boolean) from anon, authenticated, service_role;

commit;
