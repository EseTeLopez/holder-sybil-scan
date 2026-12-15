# Holder Sybil Scan

**How much of a Solana token sits in wallets that share the same funder?**

Holder Sybil Scan takes a token's holders, finds who sent each wallet its first SOL (or paid its first fee), and groups holders that share a funder. The page shows the supply split by funding source — same-funder clusters, exchanges, bridges, old and active wallets — and lets you open every group down to the wallet, with its holding and PnL.

Live demo: **https://esetelopez.github.io/holder-sybil-scan/**

Example from the first scan: in QLAUDIA, 622 wallets created on the same two days, whose first transaction was paid by one throw‑away wallet (it funded 8,372 accounts and later moved out 1,245 SOL in a single transaction), hold **63.5% of the supply** and 39 of the top 40 positions.

## Screenshots

| Supply by funding source | Breakdown on hover | Wallet list |
|---|---|---|
| ![overview](docs/overview.jpg) | ![tooltip](docs/tooltip.jpg) | ![list](docs/list.jpg) |

## What you can do on the page

- **Scan any Solana token**: paste its address. The token and its top 40 holders with PnL come from CoinGecko at once; the funding trace and the full holder list run in the background and the page updates every 15 seconds. Up to 10 scans a day; tokens already scanned stay available to everyone.
- **Rescan a saved token**: results are saved, not live. When a scan is over 24 hours old, "Rescan for fresh data" replaces it (it counts toward the 10 daily scans). Funding already traced is reused. QLAUDIA is kept as a frozen snapshot.
- Search the scanned tokens by symbol, name or address.
- Pick a token (tabs are sorted by the share held in same-funder groups).
- Read the headline finding and key figures: % in groups, % in strong clusters, % funded straight from exchanges, value held.
- Hover any share to see who is inside it (e.g. Exchanges 9.2% → Binance 43%, KuCoin 17.4%, Crypto.com 9.2%…).
- Click a share or a funder group to list its wallets: holding %, USD value, PnL (where CoinGecko provides it), funder, funding date, tx count, with links to Solscan.

## How it works

1. **Holders** — CoinGecko's `top_holders` endpoint gives the top 40 holders with PnL; Helius DAS `getTokenAccounts` gives the full holder list. Holders with ≥ 0.05% of supply are traced.
2. **Funding** — for each traced wallet we walk its signatures back to the first transaction and read who sent it SOL (`transfer` / `createAccount`) or, if none, who paid the fee.
3. **Classes**
   - *Strong cluster*: 2+ holders of the token with the same funder, new wallets (median < 50 txs) funded within 7 days.
   - *Medium cluster*: same funder, other cases.
   - *Exchanges / bridges / protocols / other entities*: funder matches an address label.
   - *Likely service*: a funder seen across 3+ tokens over more than 60 days (relayers, trading terminals).
   - *Old & active*: too much history to trace the first funding.
   - *Own funder*: nobody else among the traced holders shares it.
4. **Page** — a static `index.html` that calls the `hss_publico` edge function: read-only, except for requesting a scan or a rescan (validated against CoinGecko, capped at 10 a day). No keys reach the browser.

A shared funder is a signal, not proof: one person, a team treasury, a market maker or a bundler can look alike.

## How the CoinGecko API is used

- `GET /onchain/networks/solana/tokens/{address}` — token name, symbol and FDV for the header and USD values.
- `GET /onchain/networks/solana/tokens/{address}/info` — launchpad (e.g. pump.fun), graduation time, creator wallet and the share it still holds, GeckoTerminal score. The page flags a creator holding 20%+ and marks the creator when it funded or is one of the holders.
- `GET /onchain/networks/solana/tokens/{address}/top_holders?holders=40&include_pnl_details=true` — top holders with average buy price, buy/sell counts, realized and unrealized PnL, shown per wallet and summed per cluster.

Data shown on the page is attributed to CoinGecko ("Data provided by CoinGecko").

## How Solana is used

- Helius DAS `getTokenAccounts` and `getTokenSupply` for the full holder list and supply.
- `getSignaturesForAddress` + `getTransaction` (jsonParsed) to find each wallet's first funding transaction and fee payer.
- All analysis is on Solana mainnet SPL tokens; every wallet and funder links to Solscan.

## Repository

```
index.html                         static page (no build step)
supabase/sql/schema.sql            tables + the three views that classify holders
supabase/functions/hss/            scanner: holders (CoinGecko + Helius) and funding trace
supabase/functions/hss_publico/    public read-only API used by the page
.env.example                       secrets needed by the scanner
```

## Setup

1. Create a Supabase project and run `supabase/sql/schema.sql`.
2. Copy `.env.example` to `.env`, fill in your keys and run `supabase secrets set --env-file .env`.
3. Deploy the functions:
   ```
   supabase functions deploy hss --no-verify-jwt
   supabase functions deploy hss_publico --no-verify-jwt
   ```
4. Add tokens: `insert into hss_tokens (mint) values ('<mint address>');`
5. Run the scanner (header `x-secreto: $SCAN_SECRET`): `{"accion":"holders"}`, then `{"accion":"todos"}`, then `{"accion":"fondeo"}` repeatedly until no wallets are pending. To scan tokens requested from the page, schedule the three `pg_cron` jobs at the end of `schema.sql`.
6. Optionally fill `hss_labels` with exchange/bridge addresses.
7. Set `API` at the bottom of `index.html` to your `hss_publico` URL and open the page (or serve it with GitHub Pages).

## Built during the hackathon (since Dec 1, 2026)

The project grows out of an existing private sybil-research database for EVM and Solana. For Long Tail we built, from scratch: the CoinGecko-based holder scanner, the Solana funding tracer, the classification views, the public read-only API and this page. The private database is not part of this repository; the live demo only uses its exchange and bridge address labels.

Built for the CoinGecko × Superteam **Long Tail** hackathon.
