-- 0026_wallet_transactions.sql
-- Wallet history that adds up. credit_ledger.balance_after records
-- available_balance at the moment a row was written, which is right for the
-- ledger but misleading as a "balance after" column: a reveal holds credits
-- for the whole batch first, so each found row shows the same post-hold
-- balance, and hold/release rows aren't shown at all. 66% of visible rows
-- didn't add up from the row before (measured 2026-11), though every wallet
-- total was correct.
--
-- The ledger is append-only and stays untouched. This derives the display:
--   - one row per search/reveal run, its charges summed (other rows as is);
--   - balance_after worked backwards from the wallet's current
--     available + held, so the newest row always ties to the real balance
--     and each row differs from the one before by exactly its amount.
--
-- Held credits are included because they haven't left the account until a
-- run resolves. Security invoker with auth.uid(): the caller's RLS applies
-- and an admin calling this still sees only their own wallet.

begin;

create or replace function fn_wallet_transactions(
  p_direction text default 'all',
  p_limit integer default 20,
  p_offset integer default 0
)
returns table (
  id text,
  type text,
  amount integer,
  entries integer,
  run_type text,
  created_at timestamptz,
  balance_after integer
)
language sql
stable
security invoker
set search_path = public
as $$
  with visible as (
    select
      case
        when l.type = 'deduct' and l.reference_id is not null then 'run:' || l.reference_id::text
        else 'row:' || l.id::text
      end as id,
      l.type,
      l.reference_id,
      case
        when l.type in ('deduct', 'expiry') then -abs(l.amount)
        when l.type = 'admin_adjustment' then l.amount
        else abs(l.amount)
      end as signed_amount,
      l.created_at
    from credit_ledger l
    where l.user_id = auth.uid()
      and l.type in ('deduct', 'expiry', 'purchase', 'promo_grant', 'admin_adjustment')
  ),
  grouped as (
    select
      v.id,
      v.type,
      v.reference_id,
      sum(v.signed_amount)::integer as amount,
      count(*)::integer as entries,
      max(v.created_at) as created_at
    from visible v
    group by v.id, v.type, v.reference_id
  ),
  balanced as (
    select
      g.*,
      (
        select w.available_balance + w.held_balance
        from credit_wallets w
        where w.user_id = auth.uid()
      ) - coalesce(
        sum(g.amount) over (
          order by g.created_at desc, g.id desc
          rows between unbounded preceding and 1 preceding
        ),
        0
      ) as balance_after
    from grouped g
  )
  select
    b.id,
    b.type,
    b.amount,
    b.entries,
    r.run_type,
    b.created_at,
    b.balance_after::integer
  from balanced b
  left join enrichment_runs r on b.type = 'deduct' and r.id = b.reference_id
  where p_direction = 'all'
     or (p_direction = 'debit' and b.amount < 0)
     or (p_direction = 'credit' and b.amount >= 0)
  order by b.created_at desc, b.id desc
  limit greatest(p_limit, 0)
  offset greatest(p_offset, 0);
$$;

revoke all on function fn_wallet_transactions(text, integer, integer) from public, anon;
grant execute on function fn_wallet_transactions(text, integer, integer) to authenticated;

commit;
