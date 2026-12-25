-- Price universe: show a signed-in user only their own symbols, and find gaps by date.
--
-- 1. _current_price_universe read every user's transactions and settings, and
--    active_monitor_universe and tracked_symbol_coverage pass its rows to any
--    signed-in user. The registry's read policy exposed the same symbols
--    directly; the browser only ever reads it through these functions.
-- 2. tracked_symbol_coverage subtracted row counts, so a price on a day the
--    benchmark lacks hid a day that was missing.
-- 3. The registry also holds the earliest trade date of all users, which
--    tracked_symbol_coverage and add_tracked_symbol returned to any of them.

create or replace function public._current_price_universe(p_benchmark text default null)
returns table (
    symbol text,
    current_position text,
    required_start date,
    required_end date
)
language sql
stable
security definer
set search_path = public
as $$
    with
    -- Null for the Worker's service role, which maintains every user's prices.
    caller as (
        select auth.uid() as user_id
    ),
    normalized_settings as (
        select
            coalesce(
                nullif(public.normalize_symbol(p_benchmark), ''),
                nullif(public.normalize_symbol(selected_benchmark), ''),
                'SPY'
            ) as benchmark,
            coalesce(watchlist, '{}'::text[]) as watchlist
        from public.settings s
        cross join caller
        where caller.user_id is null or s.user_id = caller.user_id
    ),
    selected as (
        select coalesce((select benchmark from normalized_settings limit 1), 'SPY') as benchmark
    ),
    portfolio_start as (
        select min(trade_date) as first_calc_date
        from public.transactions t
        cross join caller
        where caller.user_id is null or t.user_id = caller.user_id
    ),
    tx_positions as (
        select
            public.normalize_symbol(ticker) as symbol,
            min(trade_date) as first_trade_date,
            max(trade_date) as last_trade_date,
            sum(case when side = 'buy' then shares else -shares end) as shares
        from public.transactions t
        cross join caller
        where caller.user_id is null or t.user_id = caller.user_id
        group by public.normalize_symbol(ticker)
    ),
    watchlist_symbols as (
        select distinct public.normalize_symbol(value) as symbol
        from normalized_settings, unnest(watchlist) as symbols(value)
        where public.normalize_symbol(value) <> ''
    ),
    requested as (
        select
            t.symbol,
            case when abs(coalesce(t.shares, 0)) > 1e-9 then 'active' else 'closed' end as current_position,
            t.first_trade_date as required_start,
            case when abs(coalesce(t.shares, 0)) > 1e-9 then null::date else t.last_trade_date end as required_end,
            10 as priority
        from tx_positions t
        left join public.tracked_symbols ts on ts.symbol = t.symbol
        where abs(coalesce(t.shares, 0)) > 1e-9
           or coalesce(ts.enabled, true)

        union all

        select
            s.benchmark,
            'benchmark',
            coalesce(p.first_calc_date, current_date - interval '1 year')::date,
            null::date,
            1
        from selected s
        cross join portfolio_start p
        where s.benchmark <> ''

        union all

        select
            w.symbol,
            'watchlist',
            coalesce(ts.created_at::date, current_date - interval '1 year')::date,
            null::date,
            5
        from watchlist_symbols w
        left join public.tracked_symbols ts on ts.symbol = w.symbol
    ),
    ranked as (
        select
            r.*,
            row_number() over (
                partition by r.symbol
                order by
                    case r.current_position
                        when 'benchmark' then 1
                        when 'active' then 2
                        when 'watchlist' then 3
                        else 4
                    end,
                    r.required_start nulls last
            ) as rn
        from requested r
        where r.symbol <> ''
    ),
    calendar_end as (
        select coalesce(
            (
                select max(dp.trade_date)
                from public.daily_prices dp
                join selected s on s.benchmark = dp.ticker
                where dp.trade_date <= current_date
            ),
            (
                select max(dp.trade_date)
                from public.daily_prices dp
                where dp.ticker = 'SPY'
                  and dp.trade_date <= current_date
            ),
            current_date
        ) as required_end
    )
    select
        ranked.symbol,
        ranked.current_position,
        ranked.required_start,
        case
            when ranked.current_position = 'closed'
                then coalesce(ranked.required_end, calendar_end.required_end)
            else calendar_end.required_end
        end as required_end
    from ranked
    cross join calendar_end
    where ranked.rn = 1
    order by ranked.symbol;
$$;

revoke all on function public._current_price_universe(text) from public, anon, authenticated;

create or replace function public.tracked_symbol_coverage(p_benchmark text default null)
returns table (
    symbol text,
    name text,
    asset_type text,
    daily_rows bigint,
    adjusted_rows bigint,
    first_daily_date date,
    last_daily_date date,
    price_min_date date,
    price_max_date date,
    required_start date,
    required_end date,
    coverage numeric,
    missing_days bigint,
    current_position text,
    backfill_status text,
    last_backfill_at timestamptz,
    backfill_error text,
    first_trade_date date
)
language sql
stable
security definer
set search_path = public
as $$
    with
    selected as (
        select coalesce(nullif(public.normalize_symbol(p_benchmark), ''), 'SPY') as benchmark
    ),
    universe as (
        select *
        from public._current_price_universe((select benchmark from selected))
    ),
    price_stats as (
        select
            u.symbol,
            count(dp.trade_date) filter (
                where dp.trade_date between u.required_start and u.required_end
            ) as daily_rows,
            count(dp.trade_date) filter (
                where dp.trade_date between u.required_start and u.required_end
                  and coalesce(dp.adjusted_close, 0) > 0
            ) as adjusted_rows,
            min(dp.trade_date) filter (
                where dp.trade_date between u.required_start and u.required_end
            ) as first_daily_date,
            max(dp.trade_date) filter (
                where dp.trade_date between u.required_start and u.required_end
            ) as last_daily_date,
            min(dp.trade_date) as price_min_date,
            max(dp.trade_date) as price_max_date
        from universe u
        left join public.daily_prices dp on dp.ticker = u.symbol
        group by u.symbol
    ),
    calendar as (
        select
            u.symbol,
            count(c.trade_date) as required_days,
            count(c.trade_date) filter (where dp.trade_date is null) as absent_days
        from universe u
        left join public.daily_prices c
          on c.ticker = (select benchmark from selected)
         and c.trade_date between u.required_start and u.required_end
        left join public.daily_prices dp
          on dp.ticker = u.symbol
         and dp.trade_date = c.trade_date
        group by u.symbol
    ),
    gaps as (
        select
            c.symbol,
            c.required_days,
            -- Stockholm has its own holidays, so its dates cannot be matched to
            -- a US benchmark one by one; compare the number of sessions instead.
            case when c.symbol like '%.ST'
                 then greatest(c.required_days - coalesce(ps.daily_rows, 0), 0)
                 else c.absent_days end as missing_days
        from calendar c
        left join price_stats ps on ps.symbol = c.symbol
    )
    select
        u.symbol,
        ts.name,
        ts.asset_type,
        coalesce(ps.daily_rows, 0) as daily_rows,
        coalesce(ps.adjusted_rows, 0) as adjusted_rows,
        ps.first_daily_date,
        ps.last_daily_date,
        ps.price_min_date,
        ps.price_max_date,
        u.required_start,
        u.required_end,
        case
            when coalesce(c.required_days, 0) = 0 then 1
            else round((c.required_days - c.missing_days)::numeric / c.required_days::numeric, 4)
        end as coverage,
        coalesce(c.missing_days, 0) as missing_days,
        u.current_position,
        case
            when coalesce(ps.daily_rows, 0) = 0
                 and coalesce(c.required_days, 0) > 0
                 and coalesce(ts.backfill_status, 'pending') = 'ok' then 'missing'
            else coalesce(ts.backfill_status, 'pending')
        end as backfill_status,
        ts.last_backfill_at,
        ts.backfill_error,
        -- The registry keeps the earliest trade of all users, so read the caller's own.
        (
            select min(t.trade_date)
            from public.transactions t
            where public.normalize_symbol(t.ticker) = u.symbol
              and (auth.uid() is null or t.user_id = auth.uid())
        ) as first_trade_date
    from universe u
    left join public.tracked_symbols ts on ts.symbol = u.symbol
    left join price_stats ps on ps.symbol = u.symbol
    left join gaps c on c.symbol = u.symbol
    order by u.symbol;
$$;

revoke all on function public.tracked_symbol_coverage(text) from public, anon;
grant execute on function public.tracked_symbol_coverage(text) to authenticated, service_role;

drop policy if exists "tracked_symbols_authenticated_read" on public.tracked_symbols;

create or replace function public.add_tracked_symbol(
    p_symbol text,
    p_name text default null,
    p_asset_type text default null,
    p_source text default 'manual',
    p_first_trade_date date default null
)
returns public.tracked_symbols
language plpgsql
security definer
set search_path = public
as $$
declare
    v_row public.tracked_symbols;
begin
    v_row := public._upsert_tracked_symbol(
        p_symbol,
        p_name,
        p_asset_type,
        p_source,
        p_first_trade_date
    );
    -- Another user may have registered the symbol first; do not say when.
    if auth.uid() is not null then
        v_row.first_trade_date := p_first_trade_date;
        v_row.created_at := v_row.updated_at;
    end if;
    return v_row;
end;
$$;

revoke all on function public.add_tracked_symbol(text, text, text, text, date) from public, anon;
grant execute on function public.add_tracked_symbol(text, text, text, text, date) to authenticated, service_role;
