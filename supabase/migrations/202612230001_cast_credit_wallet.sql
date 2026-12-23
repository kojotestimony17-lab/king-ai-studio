-- Frameza separate Cast Credits wallet.
-- Apply this migration in Supabase SQL Editor before enabling automatic cast debits.
create table if not exists public.cast_credit_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  balance integer not null default 0 check (balance >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.cast_credit_ledger (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  project_id text not null,
  extra_characters integer not null check (extra_characters between 1 and 15),
  credits_charged integer not null check (credits_charged > 0),
  created_at timestamptz not null default now(),
  unique (user_id, project_id)
);

alter table public.cast_credit_accounts enable row level security;
alter table public.cast_credit_ledger enable row level security;
revoke all on public.cast_credit_accounts from anon, authenticated;
revoke all on public.cast_credit_ledger from anon, authenticated;

create or replace function public.charge_cast_expansion_credits(
  p_user_id uuid,
  p_project_id text,
  p_extra_characters integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_charge integer;
  v_balance integer;
  v_existing public.cast_credit_ledger%rowtype;
begin
  if p_user_id is null or p_project_id is null or length(trim(p_project_id)) = 0
     or p_extra_characters < 1 or p_extra_characters > 15 then
    raise exception 'Invalid cast credit request';
  end if;

  select * into v_existing
  from public.cast_credit_ledger
  where user_id = p_user_id and project_id = p_project_id;

  if found then
    select balance into v_balance from public.cast_credit_accounts where user_id = p_user_id;
    return jsonb_build_object('success', true, 'already_charged', true,
      'credits_charged', v_existing.credits_charged, 'balance', coalesce(v_balance,0));
  end if;

  v_charge := p_extra_characters * 20;

  select balance into v_balance
  from public.cast_credit_accounts
  where user_id = p_user_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'error', 'INSUFFICIENT_CAST_CREDITS',
      'required', v_charge, 'balance', 0);
  end if;

  -- Recheck after taking the wallet row lock so simultaneous retries cannot double-charge.
  select * into v_existing
  from public.cast_credit_ledger
  where user_id = p_user_id and project_id = p_project_id;
  if found then
    return jsonb_build_object('success', true, 'already_charged', true,
      'credits_charged', v_existing.credits_charged, 'balance', v_balance);
  end if;

  if v_balance < v_charge then
    return jsonb_build_object('success', false, 'error', 'INSUFFICIENT_CAST_CREDITS',
      'required', v_charge, 'balance', v_balance);
  end if;

  update public.cast_credit_accounts
  set balance = balance - v_charge, updated_at = now()
  where user_id = p_user_id
  returning balance into v_balance;

  insert into public.cast_credit_ledger(user_id, project_id, extra_characters, credits_charged)
  values (p_user_id, p_project_id, p_extra_characters, v_charge);

  return jsonb_build_object('success', true, 'already_charged', false,
    'credits_charged', v_charge, 'balance', v_balance);
end;
$$;

revoke all on function public.charge_cast_expansion_credits(uuid,text,integer) from public, anon, authenticated;
grant execute on function public.charge_cast_expansion_credits(uuid,text,integer) to service_role;
