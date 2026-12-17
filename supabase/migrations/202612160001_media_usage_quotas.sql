-- Durable per-user daily quotas for AI video and audio.
-- Apply this migration in the linked Supabase project's SQL Editor before enabling these endpoints.
create table if not exists public.ks_media_usage (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  media_type text not null check (media_type in ('video','audio')),
  reference_id uuid not null,
  usage_day date not null default (timezone('utc', now())::date),
  status text not null default 'reserved' check (status in ('reserved','consumed','released')),
  created_at timestamptz not null default now(),
  unique (user_id, media_type, reference_id)
);

alter table public.ks_media_usage enable row level security;
revoke all on public.ks_media_usage from anon, authenticated;
grant all on public.ks_media_usage to service_role;

create or replace function public.ks_media_usage_action(
  p_user_id uuid,
  p_media_type text,
  p_daily_limit integer,
  p_reference_id uuid,
  p_action text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day date := (timezone('utc', now()))::date;
  v_count integer;
  v_status text;
begin
  if p_user_id is null
     or p_media_type is null
     or p_media_type not in ('video','audio')
     or p_daily_limit is null
     or p_daily_limit < 1 or p_daily_limit > 1000
     or p_reference_id is null
     or p_action is null
     or p_action not in ('reserve','consume','release') then
    return jsonb_build_object('success', false, 'error', 'invalid_arguments');
  end if;

  -- Serialize reservations per account and media type to prevent parallel bypass.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_media_type, 0));

  if p_action = 'reserve' then
    select count(*)::integer into v_count
      from public.ks_media_usage
      where user_id = p_user_id and media_type = p_media_type
        and usage_day = v_day and status in ('reserved','consumed');
    if v_count >= p_daily_limit then
      return jsonb_build_object('success', false, 'error', 'daily_limit_reached', 'used', v_count, 'limit', p_daily_limit);
    end if;
    insert into public.ks_media_usage(user_id, media_type, reference_id, usage_day, status)
      values (p_user_id, p_media_type, p_reference_id, v_day, 'reserved')
      on conflict (user_id, media_type, reference_id) do nothing;
    if not found then
      return jsonb_build_object('success', false, 'error', 'duplicate_reference');
    end if;
    return jsonb_build_object('success', true, 'used', v_count + 1, 'limit', p_daily_limit);
  end if;

  update public.ks_media_usage
     set status = case when p_action = 'consume' then 'consumed' else 'released' end
   where user_id = p_user_id and media_type = p_media_type
     and reference_id = p_reference_id and status = 'reserved';
  get diagnostics v_count = row_count;
  return jsonb_build_object('success', v_count = 1);
end;
$$;

revoke all on function public.ks_media_usage_action(uuid,text,integer,uuid,text) from public, anon, authenticated;
grant execute on function public.ks_media_usage_action(uuid,text,integer,uuid,text) to service_role;
