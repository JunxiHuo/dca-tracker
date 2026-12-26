-- Automatic Schwab sync: the quote Worker appends rows for one named user.
--
-- import_portfolio_ledger books for auth.uid(), which the service role does
-- not have. This wrapper names the user for the current transaction and calls
-- it, so an automatic row passes the same validation, deduplication, locking
-- and share-timeline check as an uploaded file. It can only append Schwab
-- rows, and only the service role can call it.
create or replace function public.sync_schwab_ledger(
    p_user_id uuid,
    p_trades jsonb,
    p_cash_events jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if p_user_id is null then
        raise exception 'user_required' using errcode = '22023';
    end if;
    perform set_config('request.jwt.claim.sub', p_user_id::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text, true);
    return public.import_portfolio_ledger('schwab', p_trades, p_cash_events, 'append');
end;
$$;

revoke all on function public.sync_schwab_ledger(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.sync_schwab_ledger(uuid, jsonb, jsonb) to service_role;
