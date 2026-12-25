-- Public share report: value foreign holdings in USD and stop counting money twice.
--
-- 0041 multiplied shares by the quote in its native currency, so a SEK holding
-- weighed about ten times too much. It also summed every cashflow row, so a
-- manual CNY transfer counted on top of the broker deposit it became, and it
-- ignored fees and broker-settled amounts. The rules below are those of
-- src/lib/calc/portfolioLedger.ts, which the owner's own pages use. The payload
-- keys are unchanged and still carry no amount.

create or replace function public.shared_portfolio(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_user_id uuid;
    v_result  jsonb;
    v_has_snapshot boolean;
    -- Today in the time zone furthest ahead. Later rows are plans, not history.
    v_through date := (now() at time zone 'UTC' + interval '14 hours')::date;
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

    select exists (
        select 1
        from public.transactions t
        join public.quote_snapshots q on q.ticker = upper(t.ticker)
        where t.user_id = v_user_id
          and q.price is not null
    ) into v_has_snapshot;

    with trades as (
        select
            t.id,
            t.ticker,
            t.side,
            t.shares,
            t.trade_date,
            t.created_at,
            t.settled_amount_usd,
            greatest(coalesce(t.fees_usd, 0), 0) as fee,
            case
                when t.source_currency = 'USD' then 1
                else t.fx_rate_to_usd
            end as usd_rate,
            case
                when t.source_currency <> 'USD' and t.source_price > 0 and t.fx_rate_to_usd > 0
                    then t.source_price * t.fx_rate_to_usd
                else t.price
            end as usd_price
        from public.transactions t
        where t.user_id = v_user_id
          and t.trade_date <= v_through
    ),
    -- The rate of the latest trade, as in usdRatesByTicker.
    rates as (
        select distinct on (ticker) ticker, usd_rate
        from trades
        where usd_rate is not null
        order by ticker, trade_date desc, created_at desc, id desc
    ),
    stats as (
        select
            ticker,
            sum(case when side = 'buy' then shares else 0 end)               as buy_shares,
            sum(case when side = 'buy' then shares * usd_price else 0 end)   as buy_notional,
            sum(case when side = 'buy' then shares else -shares end)         as net_shares
        from trades
        group by ticker
    ),
    pos as (
        select
            ticker,
            net_shares,
            case when buy_shares > 0 then buy_notional / buy_shares else 0 end as avg_buy_price,
            case when buy_shares > 0
                 then (buy_notional / buy_shares) * net_shares
                 else 0 end as remaining_cost
        from stats
        where net_shares > 0
    ),
    valued as (
        select
            p.*,
            q.change_pct as day_change_pct,
            -- Without a known rate, cost is closer than a native-currency price.
            p.net_shares * coalesce(q.price * r.usd_rate, p.avg_buy_price) as market_value
        from pos p
        left join rates r on r.ticker = p.ticker
        left join public.quote_snapshots q on q.ticker = p.ticker
    ),
    enriched as (
        select
            v.*,
            case when v.remaining_cost > 0
                 then (v.market_value - v.remaining_cost) / v.remaining_cost
                 else 0 end as return_pct
        from valued v
    ),
    flows as (
        select
            coalesce(c.effective_date, c.usd_in_date, c.cny_out_date) as event_date,
            c.usd_amount,
            case
                when c.cashflow_kind in ('broker_deposit', 'broker_withdrawal', 'stock_allocation') then 'broker'
                when coalesce(c.cashflow_kind, 'fx_transfer') = 'fx_transfer' and c.cny_amount is not null then 'manual'
                else 'internal'
            end as source
        from public.cashflows c
        where c.user_id = v_user_id
          and coalesce(c.effective_date, c.usd_in_date, c.cny_out_date) <= v_through
    ),
    basis as (
        select
            coalesce(bool_or(source = 'broker'), false) as has_broker,
            coalesce(bool_or(source = 'manual'), false) as has_manual
        from flows
    ),
    cash_days as (
        select event_date, sum(amount) as amount
        from (
            select f.event_date, coalesce(f.usd_amount, 0) as amount
            from flows f
            cross join basis b
            -- A manual transfer is the same money as the later broker deposit.
            where f.source <> 'manual' or not b.has_broker

            union all

            select
                trade_date,
                case
                    when side = 'buy' and settled_amount_usd < 0 then settled_amount_usd
                    when side = 'sell' and settled_amount_usd > 0 then settled_amount_usd
                    when side = 'buy' then -(shares * usd_price + fee)
                    else shares * usd_price - fee
                end
            from trades
        ) events
        group by event_date
    ),
    cash_running as (
        select amount, sum(amount) over (order by event_date) as balance
        from cash_days
    ),
    totals as (
        select
            coalesce((select sum(market_value) from enriched), 0) as total_mv,
            greatest(
                coalesce((select sum(amount) from cash_running), 0)
                -- With no funding records, buys the balance cannot cover were
                -- funded from outside. Credits settle before debits each day.
                - case when b.has_broker or b.has_manual then 0
                       else least(coalesce((select min(balance) from cash_running), 0), 0) end,
                0
            ) as cash_mv
        from basis b
    ),
    nav as (
        select total_mv, cash_mv, total_mv + cash_mv as total_nav
        from totals
    )
    select jsonb_build_object(
        'positions', coalesce(
            (select jsonb_agg(jsonb_build_object(
                'ticker', ticker,
                -- Explicitly securities-only; the caller can combine this with cash_weight_pct.
                'weight_pct', case when (select total_mv from nav) > 0
                                   then market_value / (select total_mv from nav)
                                   else 0 end,
                'return_pct', return_pct,
                'day_change_pct', day_change_pct
            ) order by market_value desc) from enriched),
            '[]'::jsonb
        ),
        'total_return_pct', coalesce(
            (select sum(return_pct * (market_value / nullif((select total_mv from nav), 0))) from enriched),
            0
        ),
        'cash_weight_pct', case when (select total_nav from nav) > 0
                               then (select cash_mv from nav) / (select total_nav from nav)
                               else 0 end,
        'has_snapshot_price', v_has_snapshot,
        'generated_at', to_jsonb(now())
    ) into v_result;

    return v_result;
end;
$$;

grant execute on function public.shared_portfolio(text) to anon, authenticated;
