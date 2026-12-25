-- Check manual trade edits the way imports and the app already do: net each day.
--
-- 0018 walked rows in created_at order. The table stores a trade date, not a
-- time, and an import keeps its file order. A file listing a same-day sell above
-- its buy therefore imported (0056 nets each day) and then blocked every later
-- write to that ticker, a note edit included. A position may still never end a
-- day below zero.

create or replace function public._assert_share_timeline(
    p_user_id uuid,
    p_ticker text,
    p_skip_id uuid,
    p_side text default null,
    p_shares numeric default null,
    p_trade_date date default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
    v_day record;
begin
    select trade_date, running
    into v_day
    from (
        select trade_date, sum(sum(change)) over (order by trade_date) as running
        from (
            select t.trade_date, case when t.side = 'buy' then t.shares else -t.shares end as change
            from public.transactions t
            where t.user_id = p_user_id
              and upper(t.ticker) = p_ticker
              and t.id is distinct from p_skip_id

            union all

            select p_trade_date, case when p_side = 'buy' then p_shares else -p_shares end
            where p_side is not null
        ) changes
        group by trade_date
    ) days
    where running < -1e-9
    order by trade_date
    limit 1;

    if found then
        raise exception
            'transaction would create negative shares: ticker=%, date=%, running=%',
            p_ticker, v_day.trade_date, v_day.running
            using errcode = '23514';
    end if;
end;
$$;

revoke all on function public._assert_share_timeline(uuid, text, uuid, text, numeric, date)
    from public, anon, authenticated;

create or replace function public._check_sell_shares()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    -- The import wrapper validates the whole batch once it is in place (0056).
    if current_setting('dca.import_portfolio_ledger', true) = '1' then
        if tg_op = 'DELETE' then
            return old;
        end if;
        return new;
    end if;

    if tg_op = 'DELETE' then
        perform public._assert_share_timeline(old.user_id, upper(old.ticker), old.id);
        return old;
    end if;

    if tg_op = 'UPDATE' and (old.user_id, upper(old.ticker)) is distinct from (new.user_id, upper(new.ticker)) then
        perform public._assert_share_timeline(old.user_id, upper(old.ticker), old.id);
    end if;

    perform public._assert_share_timeline(
        new.user_id, upper(new.ticker),
        case when tg_op = 'UPDATE' then old.id end,
        new.side, new.shares, new.trade_date
    );
    return new;
end;
$$;

revoke all on function public._check_sell_shares() from public, anon, authenticated;
