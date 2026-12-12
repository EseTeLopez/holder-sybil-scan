// Holder Sybil Scan - scanner. Actions (POST JSON, protected by a shared secret header):
// holders: {accion:'holders', mints?:[..]} -> CoinGecko top holders (40 = max on Solana, with PnL) -> hss_holders
// todos:   {accion:'todos', mints?:[..], min_pct?:0.05} -> ALL holders via Helius DAS getTokenAccounts (grouped by owner);
//          does not overwrite CoinGecko rows; queues in hss_fondeo the holders with >= min_pct of supply
// fondeo:  {accion:'fondeo', n?:400, par?:4} -> first SOL funder (or first fee payer) of each queued wallet (Solana RPC)
import { createClient } from 'jsr:@supabase/supabase-js@2';
const CG = 'https://pro-api.coingecko.com/api/v3';
const num = (x: any) => (x === null || x === undefined || x === '' ? null : Number(x));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
Deno.serve(async (req: Request) => {
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  if ((req.headers.get('x-secreto') ?? '') !== (Deno.env.get('SCAN_SECRET') ?? '\u0000')) return new Response('unauthorized', { status: 401 });
  const t0 = Date.now();
  const body = await req.json().catch(() => ({}));
  const res: any = { accion: body.accion, errores: [] as string[], hechas: 0, reintentos: 0 };
  const hk = Deno.env.get('HELIUS_API_KEY') ?? '';
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${hk}`;
  const rpc = async (method: string, params: unknown) => {
    for (let k = 0; k < 6; k++) {
      const r = await fetch(rpcUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (r.status === 429) { res.reintentos++; await sleep(400 * (k + 1)); continue; }
      const txt = await r.text();
      let j: any; try { j = JSON.parse(txt); } catch { throw new Error(`${method} ${r.status}: ${txt.slice(0, 80)}`); }
      if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 120)}`);
      return j.result;
    }
    throw new Error(`${method}: 429 persistent`);
  };
  try {
    let mints: string[] = body.mints || [];
    if (!mints.length && body.accion !== 'fondeo') { const { data } = await sb.from('hss_tokens').select('mint'); mints = (data || []).map((x: any) => x.mint); }
    if (body.accion === 'holders') {
      const key = Deno.env.get('COINGECKO_API_KEY') || '';
      const get = async (p: string) => { const r = await fetch(CG + p, { headers: { 'x-cg-pro-api-key': key, accept: 'application/json' } }); if (!r.ok) throw new Error(`CG ${r.status} ${p}`); return r.json(); };
      res.tokens = [];
      for (const m of mints) {
        try {
          const ti: any = await get(`/onchain/networks/solana/tokens/${m}`);
          const a = ti?.data?.attributes || {};
          const j: any = await get(`/onchain/networks/solana/tokens/${m}/top_holders?holders=40&include_pnl_details=true`);
          const hs = j?.data?.attributes?.holders || [];
          const now = new Date().toISOString();
          const rows = hs.map((h: any) => ({ mint: m, rango: h.rank, direccion: h.address, etiqueta: h.label, cantidad: num(h.amount), pct: num(h.percentage), valor_usd: num(h.value), precio_medio: num(h.average_buy_price_usd), compras: num(h.total_buy_count), ventas: num(h.total_sell_count), pnl_no_realizado: num(h.unrealized_pnl_usd), pnl_realizado: num(h.realized_pnl_usd), escaneado: now }));
          if (rows.length) { const { error } = await sb.from('hss_holders').upsert(rows); if (error) throw new Error(error.message); }
          await sb.from('hss_tokens').update({ simbolo: a.symbol, nombre: a.name, fdv: num(a.fdv_usd), escaneado: now }).eq('mint', m);
          const nuevas = rows.filter((r: any) => !/^LP$/i.test(r.etiqueta || '')).map((r: any) => ({ direccion: r.direccion }));
          if (nuevas.length) await sb.from('hss_fondeo').upsert(nuevas, { onConflict: 'direccion', ignoreDuplicates: true });
          res.tokens.push({ m, holders: rows.length, con_pnl: rows.filter((r: any) => r.compras !== null).length });
          res.hechas++;
        } catch (e) { res.errores.push(`${m}: ${(e as Error).message}`); }
      }
    } else if (body.accion === 'todos') {
      if (!hk) throw new Error('missing HELIUS_API_KEY');
      const minPct = Number(body.min_pct ?? 0.05);
      res.tokens = [];
      for (const m of mints) {
        if (Date.now() - t0 > 120000) { res.errores.push('out of time'); break; }
        try {
          const sup = await rpc('getTokenSupply', [m]);
          const dec = Number(sup?.value?.decimals || 0), total = Number(sup?.value?.amount || 0) / 10 ** dec;
          const { data: tk } = await sb.from('hss_tokens').select('fdv').eq('mint', m).single();
          const precio = tk?.fdv && total ? Number(tk.fdv) / total : null;
          const porOwner = new Map<string, number>();
          let page = 1, cuentas = 0;
          for (; page <= 30; page++) {
            const r = await rpc('getTokenAccounts', { mint: m, limit: 1000, page });
            const arr = r?.token_accounts || [];
            cuentas += arr.length;
            for (const t of arr) { const amt = Number(t.amount || 0) / 10 ** dec; if (amt > 0) porOwner.set(t.owner, (porOwner.get(t.owner) || 0) + amt); }
            if (arr.length < 1000) break;
          }
          const lista = [...porOwner.entries()].sort((a, b) => b[1] - a[1]);
          const now = new Date().toISOString();
          const rows = lista.map(([o, amt], i) => ({ mint: m, rango: i + 1, direccion: o, cantidad: amt, pct: total ? (amt / total) * 100 : null, valor_usd: precio ? amt * precio : null, escaneado: now }));
          for (let i = 0; i < rows.length; i += 1000) { const { error } = await sb.from('hss_holders').upsert(rows.slice(i, i + 1000), { onConflict: 'mint,direccion', ignoreDuplicates: true }); if (error) throw new Error(error.message); }
          const { data: lp } = await sb.from('hss_holders').select('direccion').eq('mint', m).eq('etiqueta', 'LP');
          const lps = new Set((lp || []).map((x: any) => x.direccion));
          const cola = rows.filter((r) => (r.pct || 0) >= minPct && !lps.has(r.direccion)).map((r) => ({ direccion: r.direccion }));
          for (let i = 0; i < cola.length; i += 1000) await sb.from('hss_fondeo').upsert(cola.slice(i, i + 1000), { onConflict: 'direccion', ignoreDuplicates: true });
          await sb.from('hss_tokens').update({ n_holders: rows.length }).eq('mint', m);
          res.tokens.push({ m, cuentas, holders: rows.length, encoladas: cola.length });
          res.hechas++;
        } catch (e) { res.errores.push(`${m}: ${(e as Error).message}`); }
      }
    } else if (body.accion === 'fondeo') {
      if (!hk) throw new Error('missing HELIUS_API_KEY');
      const n = Math.min(Number(body.n) || 400, 1000);
      const par = Math.min(Math.max(Number(body.par) || 4, 1), 10);
      const { data: pend, error } = await sb.from('hss_fondeo').select('direccion').eq('estado', 'pendiente').limit(n);
      if (error) throw new Error(error.message);
      const una = async (d: string) => {
        const f: any = { direccion: d, consultado: new Date().toISOString(), error: null };
        try {
          let before: string | undefined, oldest: any = null, total = 0, completo = false;
          for (let i = 0; i < 5; i++) {
            const arr = await rpc('getSignaturesForAddress', [d, before ? { limit: 1000, before } : { limit: 1000 }]) || [];
            total += arr.length;
            if (!arr.length) { completo = true; break; }
            oldest = arr[arr.length - 1]; before = oldest.signature;
            if (arr.length < 1000) { completo = true; break; }
          }
          f.n_firmas = total;
          if (!oldest) { f.estado = 'sin_tx'; return f; }
          if (!completo) { f.estado = 'muchas_tx'; return f; } // too much history: shown as "old & active"
          const tx = await rpc('getTransaction', [oldest.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
          if (!tx) { f.estado = 'sin_tx'; return f; }
          f.fecha = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString().slice(0, 10) : null;
          const ins: any[] = [...(tx.transaction?.message?.instructions || [])];
          for (const g of tx.meta?.innerInstructions || []) ins.push(...(g.instructions || []));
          let src: string | null = null, lam = 0;
          for (const x of ins) {
            const p = x.parsed; if (!p || x.program !== 'system') continue;
            const inf = p.info || {};
            if ((p.type === 'transfer' || p.type === 'transferWithSeed') && inf.destination === d && inf.source !== d) { src = inf.source; lam = Number(inf.lamports || 0); break; }
            if ((p.type === 'createAccount' || p.type === 'createAccountWithSeed') && inf.newAccount === d && inf.source !== d) { src = inf.source; lam = Number(inf.lamports || 0); break; }
          }
          const keys = tx.transaction?.message?.accountKeys || [];
          const payer = typeof keys[0] === 'string' ? keys[0] : keys[0]?.pubkey;
          if (src) { f.fondeador = src; f.tipo = 'sol'; f.valor_sol = lam / 1e9; }
          else if (payer && payer !== d) { f.fondeador = payer; f.tipo = 'pagador'; }
          else f.tipo = 'sin_entrada_sol';
          f.estado = 'hecho';
        } catch (e) { const msg = (e as Error).message; if (msg.includes('429')) return null; f.estado = 'error'; f.error = msg.slice(0, 200); }
        return f;
      };
      const lista = (pend || []).map((p: any) => p.direccion);
      const out: any[] = [];
      for (let i = 0; i < lista.length; i += par) {
        if (Date.now() - t0 > 100000) break;
        const r = await Promise.all(lista.slice(i, i + par).map(una));
        for (const x of r) if (x) out.push(x);
      }
      for (let i = 0; i < out.length; i += 500) { const { error: e2 } = await sb.from('hss_fondeo').upsert(out.slice(i, i + 500)); if (e2) throw new Error(e2.message); }
      res.hechas = out.length;
    } else throw new Error('unknown action');
  } catch (e) { res.errores.push((e as Error).message); }
  res.segundos = Math.round((Date.now() - t0) / 1000);
  return new Response(JSON.stringify(res), { headers: { 'Content-Type': 'application/json' } });
});
