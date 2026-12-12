// Holder Sybil Scan - public READ-ONLY API used by index.html.
// It only reads the hss_tokens / hss_resumen / hss_wallets views. No API keys are exposed.
// GET            -> { tokens:[...], resumen:[...] }  (per-entity breakdown trimmed to 12 + 'others')
// GET ?mint=X    -> { wallets:[...] } for that token
import { createClient } from 'jsr:@supabase/supabase-js@2';
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'content-type' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } });
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const mint = new URL(req.url).searchParams.get('mint');
  try {
    if (mint) {
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return json({ error: 'invalid mint' }, 400);
      const { data, error } = await sb.from('hss_wallets').select('direccion,rango,pct,usd,pnl,compras,ventas,fondeador,entidad,fondeo_fecha,n_firmas,clase').eq('mint', mint).order('pct', { ascending: false }).limit(5000);
      if (error) throw error;
      return json({ mint, wallets: data });
    }
    const [t, r] = await Promise.all([
      sb.from('hss_tokens').select('mint,simbolo,nombre,fdv,n_holders,escaneado'),
      sb.from('hss_resumen').select('mint,clase,wallets,pct,usd,pnl,desglose'),
    ]);
    if (t.error) throw t.error; if (r.error) throw r.error;
    const resumen = (r.data || []).map((x: any) => {
      const d = x.desglose || [];
      if (d.length <= 12) return x;
      const top = d.slice(0, 12), rest = d.slice(12);
      top.push({ entidad: 'others', wallets: rest.reduce((a: number, y: any) => a + y.wallets, 0), pct: rest.reduce((a: number, y: any) => a + Number(y.pct), 0), pct_de_clase: Math.round(rest.reduce((a: number, y: any) => a + Number(y.pct_de_clase), 0) * 10) / 10 });
      return { ...x, desglose: top };
    });
    return json({ fuente: 'Data provided by CoinGecko (onchain API) + Solana RPC', tokens: t.data, resumen });
  } catch (_e) { return json({ error: 'internal error' }, 500); }
});
