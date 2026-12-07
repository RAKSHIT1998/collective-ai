// Markets: Base tokens shown like stocks (price, 24-hour change, volume,
// market cap, candlestick charts), from GeckoTerminal's free public API,
// plus a cost-basis ledger of the swaps a person made through Collective so
// their profit or loss can be shown. Buying and selling is the Swap
// (core/swap): people trade from their own wallets and nothing is held here.
import type { Token } from './swap';
import { TOKENS, isNative, sameAddress } from './swap';

export const GT_API = 'https://api.geckoterminal.com/api/v2/networks/base';
/** ETH has no contract; its market is WETH's. */
export const WETH = '0x4200000000000000000000000000000000000006';
export const marketAddress = (t: Token) => (isNative(t) ? WETH : t.address);
/** Tokens with their own market row (WETH is shown as ETH). */
export const MARKET_TOKENS = TOKENS.filter((t) => t.symbol !== 'WETH');
export const STABLES = new Set(['USDC', 'USDT', 'DAI']);

export interface MarketRow {
  token: Token;
  price: number;
  change24h: number | null;
  volume24h: number;
  marketCap: number | null;
  liquidity: number | null;
  /** The pool the chart is drawn from (the token's busiest). */
  pool: string | null;
}

export const tokensUrl = (tokens: Token[]) => `${GT_API}/tokens/multi/${[...new Set(tokens.map(marketAddress))].join(',')}?include=top_pools`;

interface GtToken { id: string; attributes: { address: string; price_usd: string | null; volume_usd?: { h24?: string | null }; market_cap_usd?: string | null; fdv_usd?: string | null }; relationships?: { top_pools?: { data: { id: string }[] } } }
interface GtPool { id: string; attributes: { address: string; price_change_percentage?: { h24?: string }; reserve_in_usd?: string }; relationships?: { base_token?: { data: { id: string } } } }

const num = (s: string | null | undefined) => (s === null || s === undefined || s === '' || Number.isNaN(Number(s)) ? null : Number(s));

/** Turns GeckoTerminal's multi-token response into rows, in the order of `tokens`. */
export function parseTokens(tokens: Token[], body: { data?: GtToken[]; included?: GtPool[] }): MarketRow[] {
  const pools = new Map((body.included ?? []).map((p) => [p.id, p]));
  const rows: MarketRow[] = [];
  for (const t of tokens) {
    const g = body.data?.find((d) => sameAddress(d.attributes.address, marketAddress(t)));
    const price = num(g?.attributes.price_usd);
    if (!g || price === null) continue;
    const top = g.relationships?.top_pools?.data?.[0]?.id;
    const pool = top ? pools.get(top) : undefined;
    // A pool's 24-hour change is its base token's: use it only when that's this token.
    const isBase = pool?.relationships?.base_token?.data?.id === g.id;
    rows.push({
      token: t,
      price,
      change24h: isBase ? num(pool?.attributes.price_change_percentage?.h24) : null,
      volume24h: num(g.attributes.volume_usd?.h24) ?? 0,
      marketCap: num(g.attributes.market_cap_usd) ?? num(g.attributes.fdv_usd),
      liquidity: num(pool?.attributes.reserve_in_usd),
      pool: pool?.attributes.address ?? (top ? top.replace(/^base_/, '') : null),
    });
  }
  return rows;
}

export type Range = '1D' | '1W' | '1M' | '1Y';
export const RANGES: Record<Range, { frame: 'minute' | 'hour' | 'day'; aggregate: number; limit: number }> = {
  '1D': { frame: 'minute', aggregate: 15, limit: 96 },
  '1W': { frame: 'hour', aggregate: 4, limit: 42 },
  '1M': { frame: 'day', aggregate: 1, limit: 30 },
  '1Y': { frame: 'day', aggregate: 1, limit: 365 },
};
export const candlesUrl = (pool: string, t: Token, r: Range) =>
  `${GT_API}/pools/${pool}/ohlcv/${RANGES[r].frame}?aggregate=${RANGES[r].aggregate}&limit=${RANGES[r].limit}&currency=usd&token=${marketAddress(t)}`;

export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
/** GeckoTerminal's [time, open, high, low, close, volume] rows, newest first → candles oldest first. */
export function parseCandles(body: { data?: { attributes?: { ohlcv_list?: number[][] } } }): Candle[] {
  return (body.data?.attributes?.ohlcv_list ?? [])
    .filter((r) => r.length >= 6 && r.every((x) => Number.isFinite(x)))
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))
    .sort((a, b) => a.t - b.t);
}
/** The change over a set of candles, as a percentage. */
export const rangeChange = (cs: Candle[]) => (cs.length < 2 || cs[0].o === 0 ? null : ((cs[cs.length - 1].c - cs[0].o) / cs[0].o) * 100);

async function gt<T>(url: string): Promise<T> {
  let res: Response;
  try { res = await fetch(url, { headers: { accept: 'application/json' } }); } catch {
    throw new Error('Price data is unavailable right now; trying again shortly.');
  }
  if (res.status === 429) throw new Error('Price data is busy; trying again shortly.');
  if (!res.ok) throw new Error(`Price data unavailable (HTTP ${res.status}).`);
  return res.json() as Promise<T>;
}
export const fetchMarkets = async (tokens: Token[] = MARKET_TOKENS) => parseTokens(tokens, await gt(tokensUrl(tokens)));
export const fetchCandles = async (pool: string, t: Token, r: Range) => parseCandles(await gt(candlesUrl(pool, t, r)));

// ------------------------------------------------------- cost basis (P/L)

/** One swap made through Collective, as recorded on this device. Amounts are token units (not base units). */
export interface Fill { at: number; hash: string; from: string; to: string; amountIn: number; amountOut: number; usdIn: number; usdOut: number }
export interface Basis { symbol: string; qty: number; cost: number; realized: number }

/**
 * Average-cost accounting over the swaps made here. Buying a token adds its
 * dollar value at the time to its cost; selling removes cost in proportion
 * and books the difference as realized profit. Stablecoins aren't tracked.
 * Tokens obtained elsewhere have no basis, so selling more than was bought
 * here only realizes profit on the part bought here.
 */
export function ledger(fills: Fill[]): Map<string, Basis> {
  const m = new Map<string, Basis>();
  const get = (s: string) => { let b = m.get(s); if (!b) { b = { symbol: s, qty: 0, cost: 0, realized: 0 }; m.set(s, b); } return b; };
  for (const f of [...fills].sort((a, b) => a.at - b.at)) {
    if (!STABLES.has(f.to)) { const b = get(f.to); b.qty += f.amountOut; b.cost += f.usdIn; }
    if (!STABLES.has(f.from)) {
      const b = get(f.from);
      const sold = Math.min(f.amountIn, b.qty);
      if (sold > 0) {
        const part = b.cost * (sold / b.qty);
        b.realized += f.usdOut * (sold / f.amountIn) - part;
        b.cost -= part; b.qty -= sold;
        if (b.qty < 1e-12) { b.qty = 0; b.cost = 0; }
      }
    }
  }
  return m;
}
/** Unrealized profit on what was bought here and is still held, at today's price. */
export const unrealized = (b: Basis, price: number, held: number) => {
  const q = Math.min(b.qty, held);
  return q > 0 && b.qty > 0 ? q * price - b.cost * (q / b.qty) : 0;
};

const FILLS_KEY = (account: string) => `collective.swaps.v1.${account.toLowerCase()}`;
export function loadFills(storage: Pick<Storage, 'getItem'>, account: string): Fill[] {
  try { const v = JSON.parse(storage.getItem(FILLS_KEY(account)) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function saveFill(storage: Pick<Storage, 'getItem' | 'setItem'>, account: string, f: Fill) {
  const all = loadFills(storage, account).filter((x) => x.hash !== f.hash);
  all.push(f);
  storage.setItem(FILLS_KEY(account), JSON.stringify(all.slice(-500)));
}
