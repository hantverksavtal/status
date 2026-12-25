-- Mätningarna till diagrammet "Tillgänglighet senaste 30 dagarna".
-- Databasen frågar health-status varje minut och sparar själv svaret. Den
-- publika funktionen skriver aldrig, så ingen utifrån kan fylla på mätningar.
-- Går att köra om.

create or replace function public.record_probes()
returns integer
language sql
security definer
set search_path = ''
as $$
  with svar as (
    select case when r.content is json object then r.content::jsonb end as body
    from net._http_response r
    where r.status_code = 200 and r.created > now() - interval '10 minutes'
  ), rader as (
    select distinct on (ts, component)
      (s.body ->> 'checked_at')::timestamptz as ts,
      case c ->> 'name'
        when 'Database' then 'database'
        when 'Authentication' then 'auth'
        when 'BankID' then 'bankid'
        when 'API' then 'api'
      end as component,
      c ->> 'status' as status,
      (c ->> 'latency_ms')::integer as latency_ms
    from svar s, jsonb_array_elements(s.body -> 'components') c
    order by ts, component
  ), nya as (
    insert into public.probes (ts, component, status, latency_ms)
    select r.ts, r.component, r.status, r.latency_ms
    from rader r
    where r.component is not null and r.ts is not null
      and not exists (select 1 from public.probes p where p.component = r.component and p.ts = r.ts)
    returning 1
  )
  select count(*)::integer from nya
$$;
revoke all on function public.record_probes() from public, anon, authenticated;

-- Långsamt är inte nere: bara "down" sänker tillgängligheten.
create or replace function public.aggregate_daily_uptime(target_date date default (current_date - 1))
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  insert into daily_uptime (date, component, uptime_pct, p50_latency_ms, p95_latency_ms, total_probes)
  select
    target_date,
    component,
    round(100.0 * count(*) filter (where status <> 'down') / nullif(count(*), 0), 2),
    percentile_cont(0.5) within group (order by latency_ms)::integer,
    percentile_cont(0.95) within group (order by latency_ms)::integer,
    count(*)::integer
  from probes
  where ts >= target_date and ts < target_date + interval '1 day'
  group by component
  on conflict (date, component) do update set
    uptime_pct = excluded.uptime_pct,
    p50_latency_ms = excluded.p50_latency_ms,
    p95_latency_ms = excluded.p95_latency_ms,
    total_probes = excluded.total_probes;
end;
$function$;

-- Samma namn ersätter det gamla jobbet, som läste adressen ur en hemlighet som saknas.
select cron.schedule('probe-every-minute', '* * * * *', $$
  select public.record_probes();
  select net.http_get(
    url := 'https://cgmqwixncclmhflgqutf.supabase.co/functions/v1/health-status',
    timeout_milliseconds := 10000
  );
$$);

-- Dagens stapel fylls på under dagen. Gårdagen slutförs 00:05 av aggregate-daily-uptime.
select cron.schedule('aggregate-today', '*/10 * * * *', $$select public.aggregate_daily_uptime(current_date)$$);
