-- Keep the error of a failed performance cache refresh.
--
-- The refresh wrote its error to the cache row and then re-raised, which rolled
-- that write back: the status page never showed a reason, and one failing user
-- aborted the whole scheduled batch. It now returns the error. The browser
-- already treats a payload with an "error" key as a failure.

create or replace function public._refresh_performance_history_cache_for_user(
    p_user_id uuid,
    p_benchmark text default 'SPY'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_benchmark text := upper(coalesce(nullif(trim(p_benchmark), ''), 'SPY'));
    v_history jsonb;
    v_started_at timestamptz := clock_timestamp();
    v_generated_at timestamptz := now();
    v_source_hash text;
    v_refresh_ms integer;
begin
    v_source_hash := public._performance_source_hash(p_user_id, v_benchmark);
    v_history := public._performance_history_for_user_fast(p_user_id, v_benchmark);
    -- Warnings in older TWR builders contained NAV/flow diagnostics. They are
    -- internal troubleshooting data, not part of the public cache contract.
    v_history := v_history - 'warnings';
    v_refresh_ms := greatest(0, floor(extract(epoch from clock_timestamp() - v_started_at) * 1000)::integer);

    insert into public.performance_history_cache (
        user_id, benchmark, method, history, dirty, source_hash, refresh_ms,
        error, last_refresh_attempt_at, generated_at, updated_at
    )
    values (
        p_user_id, v_benchmark, 'TWR', v_history, false, v_source_hash, v_refresh_ms,
        null, v_generated_at, v_generated_at, v_generated_at
    )
    on conflict (user_id, benchmark, method) do update set
        history = excluded.history,
        dirty = false,
        source_hash = excluded.source_hash,
        refresh_ms = excluded.refresh_ms,
        error = null,
        last_refresh_attempt_at = excluded.last_refresh_attempt_at,
        generated_at = excluded.generated_at,
        updated_at = excluded.updated_at;

    delete from public.performance_daily_pnl_cache
    where user_id = p_user_id
      and benchmark = v_benchmark;

    insert into public.performance_daily_pnl_cache (
        user_id, benchmark, trade_date, daily_pnl_user, generated_at
    )
    select
        p_user_id, v_benchmark, daily.trade_date, daily.daily_pnl_user, v_generated_at
    from public._performance_daily_pnl_for_user(p_user_id, v_benchmark) daily;

    return v_history || jsonb_build_object('refresh_ms', v_refresh_ms);
exception when others then
    insert into public.performance_history_cache (
        user_id, benchmark, method, history, dirty, error,
        last_refresh_attempt_at, generated_at, updated_at
    )
    values (
        p_user_id, v_benchmark, 'TWR',
        jsonb_build_object('series', '[]'::jsonb, 'generated_at', to_jsonb(now())),
        true, sqlerrm, now(), now(), now()
    )
    on conflict (user_id, benchmark, method) do update set
        dirty = true,
        error = excluded.error,
        last_refresh_attempt_at = excluded.last_refresh_attempt_at,
        updated_at = excluded.updated_at;
    return jsonb_build_object('error', sqlerrm);
end;
$$;

revoke all on function public._refresh_performance_history_cache_for_user(uuid, text) from public, anon, authenticated;

create or replace function public.refresh_performance_history_cache(p_benchmark text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_history jsonb;
    v_benchmark text;
begin
    if auth.uid() is null then
        return jsonb_build_object('error', 'not_authenticated');
    end if;

    v_benchmark := public._selected_benchmark_for_user(auth.uid(), p_benchmark);
    v_history := public._refresh_performance_history_cache_for_user(auth.uid(), v_benchmark);
    if v_history ? 'error' then
        return jsonb_build_object('error', v_history ->> 'error');
    end if;
    return jsonb_build_object(
        'ok', true,
        'points', public._history_points_count(v_history),
        'generated_at', coalesce(v_history->>'generated_at', now()::text),
        'benchmark', coalesce(v_history->>'benchmark', v_benchmark),
        'method', coalesce(v_history->>'method', 'TWR'),
        'refresh_ms', (v_history->>'refresh_ms')::integer
    );
end;
$$;

grant execute on function public.refresh_performance_history_cache(text) to authenticated;

create or replace function public.refresh_due_performance_caches(p_limit integer default 25)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 100);
    v_count integer := 0;
    v_failed integer := 0;
    r record;
begin
    for r in
        select user_id, benchmark
        from public.performance_history_cache
        where dirty = true
           or source_hash is distinct from public._performance_source_hash(user_id)
        order by updated_at
        limit v_limit
    loop
        if public._refresh_performance_history_cache_for_user(r.user_id, r.benchmark) ? 'error' then
            v_failed := v_failed + 1;
        else
            v_count := v_count + 1;
        end if;
    end loop;

    return jsonb_build_object('ok', true, 'refreshed', v_count, 'failed', v_failed, 'limit', v_limit, 'generated_at', to_jsonb(now()));
end;
$$;

revoke all on function public.refresh_due_performance_caches(integer) from public, anon, authenticated;
grant execute on function public.refresh_due_performance_caches(integer) to service_role;

create or replace function public.refresh_shared_history_cache(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_user_id uuid;
    v_history jsonb;
    v_refresh_ms integer;
begin
    select user_id into v_user_id
    from public.share_links
    where token = p_token
      and revoked = false
      and (expires_at is null or expires_at > now())
    limit 1;

    if v_user_id is null then
        return jsonb_build_object('error', 'invalid_or_expired_token');
    end if;

    v_history := public._refresh_performance_history_cache_for_user(v_user_id, 'SPY');
    if v_history ? 'error' then
        return jsonb_build_object('error', v_history ->> 'error');
    end if;
    v_refresh_ms := nullif(v_history->>'refresh_ms', '')::integer;

    return jsonb_build_object(
        'ok', true,
        'points', public._history_points_count(v_history),
        'benchmark', coalesce(v_history->>'benchmark', 'SPY'),
        'method', coalesce(v_history->>'method', 'TWR'),
        'refresh_ms', v_refresh_ms,
        'updated_at', to_jsonb(now()),
        'generated_at', coalesce(v_history->'generated_at', to_jsonb(now()))
    );
end;
$$;

revoke all on function public.refresh_shared_history_cache(text) from public, anon, authenticated;
grant execute on function public.refresh_shared_history_cache(text) to authenticated;
