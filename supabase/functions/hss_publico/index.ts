// Holder Sybil Scan - public API used by index.html. No keys reach the browser.
// GET            -> { tokens, resumen, cupo }   (per-entity breakdown trimmed to 12 + 'others')
// GET ?mint=X    -> { wallets } for that token
// POST {mint}    -> request a scan of a new Solana token (max 10 new tokens per 24 h).
//                   Stage 1 runs here: CoinGecko token data + top 40 holders with PnL, queued for the funding trace.
//                   {mint, reescanear:true} scans a saved token again (after 24 h; shares the daily limit; frozen tokens are refused).
//                   Stage 2 (full holder list) and the funding trace run from pg_cron.
import { createClient } from 'jsr:@supabase/supabase-js@2';
const LIMITE = 10;
const CG = 'https://pro-api.coingecko.com/api/v3';
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type' };
const json = (b: unknown, s = 200, cache = true) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': cache ? 'public, max-age=20' : 'no-store' } });
const num = (x: any) => (x === null || x === undefined || x === '' ? null : Number(x));
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LP: [string, string][] = [['pump-fun', 'pump.fun'], ['bonk', 'letsbonk.fun'], ['bags', 'Bags'], ['believe', 'Believe'], ['moonshot', 'Moonshot'], ['boop', 'boop.fun'], ['launchlab', 'Raydium LaunchLab'], ['heaven', 'Heaven'], ['jupiter', 'Jupiter Studio'], ['daos', 'daos.fun'], ['meteora', 'Meteora DBC']];
const cgGet = (p: string) => fetch(CG + p, { headers: { 'x-cg-pro-api-key': Deno.env.get('COINGECKO_API_KEY') || '', accept: 'application/json' } });
const helius = () => Deno.env.get('HELIUS_API_KEY') || '';
const filas = (hs: any[], mint: string, now: string) => hs.map((h: any) => ({ mint, rango: h.rank, direccion: h.address, etiqueta: h.label, cantidad: num(h.amount), pct: num(h.percentage), valor_usd: num(h.value), precio_medio: num(h.average_buy_price_usd), compras: num(h.total_buy_count), ventas: num(h.total_sell_count), pnl_no_realizado: num(h.unrealized_pnl_usd), pnl_realizado: num(h.realized_pnl_usd), escaneado: now }));
const NO: Record<string, [string, number]> = { bloqueado: ['This scan is kept as a frozen snapshot.', 409], en_curso: ['This token is being scanned right now.', 409], reciente: ['This token was scanned less than 24 hours ago.', 409], sin_cupo: [`The daily limit of ${LIMITE} scans is reached. Try again tomorrow.`, 429], sin_holders: ['CoinGecko returned no holders. The saved scan was kept.', 502] };
// The saved scan is only replaced (in one transaction) once CoinGecko and Helius have both answered.
async function reescanear(sb: any, t: any, cupo: number) {
  const no = (k: string) => json({ error: NO[k]?.[0] || 'The rescan could not start.' }, NO[k]?.[1] || 500, false);
  if (t.bloqueado) return no('bloqueado');
  if (t.estado !== 'completo') return no('en_curso');
  if (t.escaneado && Date.parse(t.escaneado) > Date.now() - 86400000) return no('reciente');
  if (cupo <= 0) return no('sin_cupo');
  const base = `/onchain/networks/solana/tokens/${t.mint}`;
  const [r1, r2, r3] = await Promise.all([cgGet(base), cgGet(`${base}/top_holders?holders=40&include_pnl_details=true`),
    fetch(`https://mainnet.helius-rpc.com/?api-key=${helius()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccounts', params: { mint: t.mint, limit: 1, page: 1 } }) })]);
  if (!r1.ok || !r2.ok) return json({ error: 'CoinGecko did not answer. The saved scan was kept.' }, 502, false);
  const hel = await r3.json().catch(() => null);
  if (!r3.ok || !hel?.result?.token_accounts?.length) return json({ error: 'The Solana data source did not answer. The saved scan was kept.' }, 502, false);
  const a = (await r1.json())?.data?.attributes || {};
  const rows = filas((await r2.json())?.data?.attributes?.holders || [], t.mint, new Date().toISOString());
  const { data: res, error } = await sb.rpc('hss_reescanear', { p_mint: t.mint, p_simbolo: a.symbol ?? null, p_nombre: a.name ?? null, p_fdv: num(a.fdv_usd), p_holders: rows, p_limite: LIMITE });
  if (error) throw error;
  if (res !== 'ok') return no(res);
  await info(sb, t.mint).catch(() => null);
  await sb.from('ejecuciones').insert({ funcion: 'hss_publico', resultado: { accion: 'reescanear', mint: t.mint, holders: rows.length } });
  return json({ ok: true, mint: t.mint, estado: 'top40', holders: rows.length }, 200, false);
}
// Launchpad, graduation and creator wallet from CoinGecko token info (falls back to the mint suffix)
async function info(sb: any, mint: string) {
  const r = await cgGet(`/onchain/networks/solana/tokens/${mint}/info`);
  const a = r.ok ? ((await r.json())?.data?.attributes || {}) : {};
  const cats: string[] = a.gt_category_ids || [];
  let lp = LP.find(([k]) => cats.some((c) => c.includes(k)))?.[1] || null;
  if (!lp) lp = /pump$/.test(mint) ? 'pump.fun' : /bonk$/.test(mint) ? 'letsbonk.fun' : /BAGS$/.test(mint) ? 'Bags' : (a.launchpad_details ? 'launchpad' : null);
  const d = a.launchpad_details || null;
  const row = { launchpad: lp, graduado: d ? !!d.completed : null, graduado_en: d?.completed_at || null, creador: a.developer_address || null, creador_pct: num(a.developer_holding_percentage), gt_score: num(a.gt_score), info_en: new Date().toISOString() };
  await sb.from('hss_tokens').update(row).eq('mint', mint);
  return { mint, ok: r.ok, ...row };
}
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const desde = new Date(Date.now() - 86400000).toISOString();
  const cupo = async () => { const { count } = await sb.from('hss_tokens').select('mint', { count: 'exact', head: true }).gte('pedido', desde); return Math.max(0, LIMITE - (count || 0)); };
  try {
    if (req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (body.accion === 'info') { // internal: refresh token info (needs the project secret)
        if ((req.headers.get('x-secreto') ?? '') !== (Deno.env.get('SCAN_SECRET') ?? '\u0000')) return json({ error: 'unauthorized' }, 401, false);
        const q = sb.from('hss_tokens').select('mint');
        const { data: ts } = await (body.todos ? q : q.is('info_en', null));
        const out = []; for (const t of ts || []) out.push(await info(sb, t.mint));
        return json({ hechas: out.length, tokens: out }, 200, false);
      }
      const mint = String(body.mint || '').trim();
      if (!MINT.test(mint)) return json({ error: 'That is not a Solana token address.' }, 400, false);
      const { data: ya } = await sb.from('hss_tokens').select('mint,estado,escaneado,bloqueado').eq('mint', mint).maybeSingle();
      if (ya && body.reescanear === true) return await reescanear(sb, ya, await cupo());
      if (ya) return json({ ok: true, mint, estado: ya.estado, ya: true }, 200, false);
      if ((await cupo()) <= 0) return json({ error: `The daily limit of ${LIMITE} scans is reached. Try again tomorrow.` }, 429, false);
      const get = cgGet;
      const r1 = await get(`/onchain/networks/solana/tokens/${mint}`);
      if (r1.status === 404) return json({ error: 'CoinGecko does not list this token on Solana.' }, 404, false);
      if (!r1.ok) return json({ error: 'CoinGecko did not answer. Try again in a minute.' }, 502, false);
      const a = (await r1.json())?.data?.attributes || {};
      const now = new Date().toISOString();
      const { error: e1 } = await sb.from('hss_tokens').insert({ mint, simbolo: a.symbol, nombre: a.name, fdv: num(a.fdv_usd), escaneado: now, estado: 'top40', origen: 'usuario', pedido: now });
      if (e1) return json({ ok: true, mint, estado: 'top40', ya: true }, 200, false); // inserted by a parallel request
      const r2 = await get(`/onchain/networks/solana/tokens/${mint}/top_holders?holders=40&include_pnl_details=true`);
      let n = 0;
      if (r2.ok) {
        const hs = (await r2.json())?.data?.attributes?.holders || [];
        const rows = filas(hs, mint, now);
        if (rows.length) await sb.from('hss_holders').upsert(rows);
        const cola = rows.filter((r: any) => !/^LP$/i.test(r.etiqueta || '')).map((r: any) => ({ direccion: r.direccion }));
        if (cola.length) await sb.from('hss_fondeo').upsert(cola, { onConflict: 'direccion', ignoreDuplicates: true });
        n = rows.length;
      }
      await info(sb, mint).catch(() => null);
      await sb.from('ejecuciones').insert({ funcion: 'hss_publico', resultado: { accion: 'pedir', mint, holders: n } });
      return json({ ok: true, mint, estado: 'top40', simbolo: a.symbol, holders: n }, 200, false);
    }
    if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405, false);
    const mint = new URL(req.url).searchParams.get('mint');
    if (mint) {
      if (!MINT.test(mint)) return json({ error: 'invalid mint' }, 400);
      const { data, error } = await sb.from('hss_wallets').select('direccion,rango,pct,usd,pnl,compras,ventas,fondeador,entidad,fondeo_fecha,n_firmas,clase').eq('mint', mint).order('pct', { ascending: false }).limit(5000);
      if (error) throw error;
      return json({ mint, wallets: data });
    }
    const [t, r, c] = await Promise.all([
      sb.from('hss_tokens').select('mint,simbolo,nombre,fdv,n_holders,escaneado,estado,origen,pedido,bloqueado,launchpad,graduado,graduado_en,creador,creador_pct,gt_score'),
      sb.from('hss_resumen').select('mint,clase,wallets,pct,usd,pnl,desglose'),
      cupo(),
    ]);
    if (t.error) throw t.error; if (r.error) throw r.error;
    const resumen = (r.data || []).map((x: any) => {
      const d = x.desglose || [];
      if (d.length <= 12) return x;
      const top = d.slice(0, 12), rest = d.slice(12);
      top.push({ entidad: 'others', wallets: rest.reduce((a: number, y: any) => a + y.wallets, 0), pct: rest.reduce((a: number, y: any) => a + Number(y.pct), 0), pct_de_clase: Math.round(rest.reduce((a: number, y: any) => a + Number(y.pct_de_clase), 0) * 10) / 10 });
      return { ...x, desglose: top };
    });
    return json({ fuente: 'Data provided by CoinGecko (onchain API) + Solana RPC', limite: LIMITE, cupo: c, tokens: t.data, resumen });
  } catch (_e) { return json({ error: 'internal error' }, 500, false); }
});
