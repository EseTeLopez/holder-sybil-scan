-- Holder Sybil Scan - schema (Supabase / Postgres)

create table if not exists public.hss_tokens (
  mint text primary key, simbolo text, nombre text, grupo text,
  fdv numeric, liquidez numeric, vol24 numeric, compradores24 integer, vendedores24 integer,
  creado timestamptz, escaneado timestamptz, n_holders integer,
  estado text default 'completo',   -- 'top40' = scan requested, 'holders' = full holder list loading
  origen text default 'demo',       -- 'usuario' for tokens requested from the page
  pedido timestamptz,               -- last scan or rescan request (max 10 per 24 h)
  bloqueado boolean not null default false,  -- true = frozen snapshot, cannot be rescanned
  launchpad text, graduado boolean, graduado_en timestamptz,  -- from CoinGecko token info
  creador text, creador_pct numeric, gt_score numeric, info_en timestamptz);

create table if not exists public.hss_holders (
  mint text, rango integer, direccion text, etiqueta text, cantidad numeric, pct numeric, valor_usd numeric,
  precio_medio numeric, compras integer, ventas integer, pnl_no_realizado numeric, pnl_realizado numeric,
  escaneado timestamptz default now(), primary key (mint, direccion));

create table if not exists public.hss_fondeo (
  direccion text primary key, fondeador text, tipo text, valor_sol numeric, fecha date, n_firmas integer,
  estado text default 'pendiente', consultado timestamptz, error text);

-- Address labels used to split funders into exchanges, bridges, protocols...
-- tipo: 'CEX' | 'Bridge' | 'Protocol' | 'Mixer' | 'Exploiter' | anything else -> other labelled entity.
-- In the live deployment this is filled from a private label set (not published).
create table if not exists public.hss_labels (
  direccion text primary key, entidad text, tipo text);

alter table public.hss_tokens enable row level security;
alter table public.hss_holders enable row level security;
alter table public.hss_fondeo enable row level security;
alter table public.hss_labels enable row level security;

-- One row per scanned holder, with its class
create or replace view public.hss_wallets as
with h0 as (
  select h.mint, h.direccion, h.rango, h.pct, h.valor_usd, h.compras, h.ventas,
         case when h.compras is not null then coalesce(h.pnl_realizado,0)+coalesce(h.pnl_no_realizado,0) end pnl,
         f.estado, f.fondeador, f.fecha, f.n_firmas
  from hss_holders h join hss_fondeo f on f.direccion=h.direccion
  where coalesce(h.etiqueta,'')<>'LP'),
et as (
  select direccion, entidad,
    case when lower(tipo)='cex' then 'exchange' when tipo='Bridge' then 'puente' when tipo='Protocol' then 'protocolo'
         when tipo='Mixer' then 'mezclador' when tipo ilike 'exploiter%' then 'hacker' else 'otra_entidad' end cat
  from hss_labels),
fd as (
  select h0.fondeador, count(distinct h0.mint) tokens, max(h0.fecha)-min(h0.fecha) dias, et.cat, et.entidad
  from h0 left join et on et.direccion=h0.fondeador
  where h0.estado='hecho' and h0.fondeador is not null group by h0.fondeador, et.cat, et.entidad),
g as (
  select mint, fondeador, count(*) n, percentile_cont(0.5) within group (order by n_firmas) med, max(fecha)-min(fecha) span
  from h0 where estado='hecho' and fondeador is not null group by 1,2)
select h0.mint, t.simbolo, h0.direccion, h0.rango, round(h0.pct,4) pct, round(h0.valor_usd,2) usd, round(h0.pnl,2) pnl,
  h0.compras, h0.ventas, h0.fondeador, fd.entidad, h0.fecha fondeo_fecha, h0.n_firmas,
  case when h0.estado='pendiente' then 'pendiente'                          -- funding not traced yet
       when h0.estado='muchas_tx' then 'antigua_activa'                       -- too much history to trace
       when h0.estado<>'hecho' or h0.fondeador is null then 'sin_dato'
       when fd.cat is not null then fd.cat                                     -- labelled exchange / bridge / ...
       when fd.tokens>=3 and fd.dias>60 then 'servicio_probable'               -- funder seen across 3+ tokens for months
       when fd.tokens>=3 then 'revisar'
       when g.n>=2 and g.med<50 and g.span<=7 then 'cluster_fuerte'            -- new wallets funded within 7 days
       when g.n>=2 then 'cluster_medio'
       else 'individual' end clase
from h0 join hss_tokens t on t.mint=h0.mint
left join fd on fd.fondeador=h0.fondeador
left join g on g.mint=h0.mint and g.fondeador=h0.fondeador;

-- One row per token + funder
create or replace view public.hss_clusters as
select mint, simbolo, fondeador, entidad, clase, count(*) wallets, round(sum(pct),4) pct, round(sum(usd),2) usd,
  round(sum(pnl),2) pnl, count(pnl) con_pnl, min(fondeo_fecha) desde, max(fondeo_fecha) hasta
from hss_wallets where fondeador is not null group by 1,2,3,4,5;

-- Share of supply per token and class, with a per-entity breakdown for the tooltip
create or replace view public.hss_resumen as
select w.mint, w.simbolo, w.clase, count(*) wallets, round(sum(w.pct),3) pct, round(sum(w.usd)) usd, round(sum(w.pnl)) pnl,
  (select jsonb_agg(jsonb_build_object('entidad',e.ent,'wallets',e.n,'pct',e.p,'pct_de_clase',e.pc) order by e.p desc)
   from (select ent, n, p, round(100*p/nullif(sum(p) over (),0),1) pc from
          (select coalesce(x.entidad, x.fondeador, 'sin fondeadora') ent, count(*) n, round(sum(x.pct),3) p
           from hss_wallets x where x.mint=w.mint and x.clase=w.clase group by 1) e0) e) desglose
from hss_wallets w group by 1,2,3;

revoke all on public.hss_wallets, public.hss_clusters, public.hss_resumen from anon, authenticated;

-- Rescan: replaces the saved holders of a token in one transaction. Called by hss_publico only.
create or replace function public.hss_reescanear(p_mint text, p_simbolo text, p_nombre text, p_fdv numeric, p_holders jsonb, p_limite integer default 10)
returns text language plpgsql security invoker set search_path to 'public' as $$
declare t public.hss_tokens; v_now timestamptz := now();
begin
  if coalesce(jsonb_array_length(p_holders),0)=0 then return 'sin_holders'; end if;
  perform pg_advisory_xact_lock(hashtext('hss_reescanear'));
  select * into t from public.hss_tokens where mint=p_mint for update;
  if not found then return 'no_existe'; end if;
  if t.bloqueado then return 'bloqueado'; end if;
  if t.estado<>'completo' then return 'en_curso'; end if;
  if t.escaneado > v_now - interval '24 hours' then return 'reciente'; end if;
  if (select count(*) from public.hss_tokens where pedido >= v_now - interval '24 hours') >= p_limite then return 'sin_cupo'; end if;
  delete from public.hss_holders where mint=p_mint;
  insert into public.hss_holders (mint,rango,direccion,etiqueta,cantidad,pct,valor_usd,precio_medio,compras,ventas,pnl_no_realizado,pnl_realizado,escaneado)
  select p_mint,x.rango,x.direccion,x.etiqueta,x.cantidad,x.pct,x.valor_usd,x.precio_medio,x.compras,x.ventas,x.pnl_no_realizado,x.pnl_realizado,v_now
  from jsonb_to_recordset(p_holders) as x(rango int,direccion text,etiqueta text,cantidad numeric,pct numeric,valor_usd numeric,precio_medio numeric,compras int,ventas int,pnl_no_realizado numeric,pnl_realizado numeric)
  on conflict (mint,direccion) do nothing;
  insert into public.hss_fondeo (direccion)
  select distinct direccion from public.hss_holders where mint=p_mint and upper(coalesce(etiqueta,''))<>'LP'
  on conflict (direccion) do nothing;
  update public.hss_tokens set simbolo=coalesce(p_simbolo,simbolo), nombre=coalesce(p_nombre,nombre), fdv=p_fdv,
    escaneado=v_now, pedido=v_now, estado='top40', n_holders=null where mint=p_mint;
  return 'ok';
end $$;
revoke all on function public.hss_reescanear(text,text,text,numeric,jsonb,integer) from public, anon, authenticated;
grant execute on function public.hss_reescanear(text,text,text,numeric,jsonb,integer) to service_role;

-- On-demand scans (pg_cron + pg_net). Replace the URL and secret with yours.
-- 1) funding trace: every minute, 150 queued wallets
-- select cron.schedule('hss_fondeo','* * * * *',$$select net.http_post('https://<project>.supabase.co/functions/v1/hss',
--   '{"accion":"fondeo","n":150,"par":4}'::jsonb, headers:='{"Content-Type":"application/json","x-secreto":"<SCAN_SECRET>"}'::jsonb)
--   where exists (select 1 from public.hss_fondeo where estado='pendiente')$$);
-- 2) full holder list for one requested token per minute
-- select cron.schedule('hss_tick','* * * * *',$$with m as (update public.hss_tokens set estado='holders'
--   where mint=(select mint from public.hss_tokens where estado='top40' order by pedido limit 1) returning mint)
--   select net.http_post('https://<project>.supabase.co/functions/v1/hss', jsonb_build_object('accion','todos','mints',jsonb_build_array(mint)),
--   headers:='{"Content-Type":"application/json","x-secreto":"<SCAN_SECRET>"}'::jsonb) from m$$);
-- 3) close scans once the full list is in (or after 10 minutes if it failed)
-- select cron.schedule('hss_cierre','* * * * *',$$update public.hss_tokens set estado='completo'
--   where estado='holders' and (n_holders is not null or pedido < now() - interval '10 minutes')$$);
