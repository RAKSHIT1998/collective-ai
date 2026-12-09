// Earn: provide liquidity to Aerodrome's classic pools on Base and earn a
// share of their trading fees. Everything happens from the person's own
// wallet; the LP tokens (their share of the pool) go straight to it, and
// Collective never holds funds or keys.
//
// Aerodrome's classic-pool reward gauges were switched off on-chain (AERO
// emissions ended 22 Oct 2026), so there is no staking here: liquidity earns
// the pool's trading fee, which the holder collects with claimFees().
import { BASE_RPC, Token, tokenBySymbol } from './swap';

export const AERO_ROUTER = '0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43';
export const AERO_FACTORY = '0x420DD381b31aEf6683db6B902084cB0FFECe40Da';
export const WETH_ADDRESS = '0x4200000000000000000000000000000000000006';

export interface PoolDef {
  address: string;
  /** Symbols from the swap token list; WETH is deposited and withdrawn as ETH. */
  a: string;
  b: string;
  stable: boolean;
}

/**
 * Classic Aerodrome pools where both tokens are on the verified token list and
 * there was real liquidity (checked on Base: router.poolFor, totalSupply and
 * GeckoTerminal reserves, 9 Dec 2026). Live numbers are read when shown.
 */
export const POOLS: PoolDef[] = [
  { address: '0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d', a: 'USDC', b: 'AERO', stable: false },
  { address: '0xcdac0d6c6c59727a65f871236188350531885c43', a: 'WETH', b: 'USDC', stable: false },
  { address: '0x7f670f78b17dec44d5ef68a48740b6f8849cc2e6', a: 'WETH', b: 'AERO', stable: false },
  { address: '0x21594b992f68495dd28d605834b58889d0a727c7', a: 'WETH', b: 'VIRTUAL', stable: false },
  { address: '0xdb79cecfd1897d2f60b0ea7af072ca9a9e71047c', a: 'USDC', b: 'VIRTUAL', stable: false },
  { address: '0xb909f567c5c2bb1a4271349708cc4637d7318b4a', a: 'cbBTC', b: 'VIRTUAL', stable: false },
  { address: '0x2578365b3dfa7ffe60108e181efb79feddec2319', a: 'WETH', b: 'cbBTC', stable: false },
  { address: '0x44ecc644449fc3a9858d2007caa8cfaa4c561f91', a: 'WETH', b: 'cbETH', stable: false },
  { address: '0x89d0f320ac73dd7d9513ffc5bc58d1161452a657', a: 'WETH', b: 'WELL', stable: false },
  { address: '0x3548029694fbb241d45fb24ba0cd9c9d4e745f16', a: 'WETH', b: 'USDC', stable: true },
  { address: '0x2c4909355b0c036840819484c3a882a95659abf3', a: 'WETH', b: 'DEGEN', stable: false },
];

/** The ERC-20 token behind a pool side (WETH for ETH). */
export function poolToken(sym: string): Token {
  const t = tokenBySymbol(sym === 'ETH' ? 'WETH' : sym);
  if (!t) throw new Error(`Unknown token ${sym}`);
  return t;
}
/** What the person deposits and gets back: ETH in place of WETH. */
export const shownSymbol = (sym: string) => (sym === 'WETH' ? 'ETH' : sym);

/** token0 is the lower address, as in the pool contract. */
export function sorted(p: PoolDef): [Token, Token] {
  const a = poolToken(p.a), b = poolToken(p.b);
  return BigInt(a.address) < BigInt(b.address) ? [a, b] : [b, a];
}

// ------------------------------------------------------------------ encoding

const word = (v: string | bigint | boolean): string => {
  if (typeof v === 'boolean') return (v ? 1n : 0n).toString(16).padStart(64, '0');
  if (typeof v === 'bigint') {
    if (v < 0n) throw new Error('negative amount');
    return v.toString(16).padStart(64, '0');
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`bad address ${v}`);
  return v.slice(2).toLowerCase().padStart(64, '0');
};

export const SEL = {
  getReserves: '0x0902f1ac',
  totalSupply: '0x18160ddd',
  balanceOf: '0x70a08231',
  claimFees: '0xd294f093',
  getFee: '0xcc56b2c5',
  addLiquidity: '0x5a47ddc3',
  addLiquidityETH: '0xb7e0d4c0',
  removeLiquidity: '0x0dede6c4',
  removeLiquidityETH: '0xd7b0e0a5',
};

export const balanceOfCall = (owner: string) => SEL.balanceOf + word(owner);
export const feeCall = (p: PoolDef) => SEL.getFee + word(p.address) + word(p.stable);

export interface TxCall { to: string; data: string; value: string }

/** Desired and minimum amounts, keyed by the pool's own a/b order. */
export interface Amounts { a: bigint; b: bigint; minA: bigint; minB: bigint }

const isWeth = (sym: string) => sym === 'WETH';

/** The router call that deposits both tokens (ETH for the WETH side) and sends the LP tokens to `to`. */
export function addLiquidityCall(p: PoolDef, x: Amounts, to: string, deadline: bigint): TxCall {
  if (x.a <= 0n || x.b <= 0n) throw new Error('Enter an amount.');
  if (isWeth(p.a) || isWeth(p.b)) {
    const [tok, amt, min, eth, ethMin] = isWeth(p.a) ? [poolToken(p.b), x.b, x.minB, x.a, x.minA] : [poolToken(p.a), x.a, x.minA, x.b, x.minB];
    return {
      to: AERO_ROUTER, value: '0x' + eth.toString(16),
      data: SEL.addLiquidityETH + word(tok.address) + word(p.stable) + word(amt) + word(min) + word(ethMin) + word(to) + word(deadline),
    };
  }
  return {
    to: AERO_ROUTER, value: '0x0',
    data: SEL.addLiquidity + word(poolToken(p.a).address) + word(poolToken(p.b).address) + word(p.stable)
      + word(x.a) + word(x.b) + word(x.minA) + word(x.minB) + word(to) + word(deadline),
  };
}

/** The router call that burns `liquidity` LP tokens and pays both tokens (ETH for WETH) to `to`. */
export function removeLiquidityCall(p: PoolDef, liquidity: bigint, minA: bigint, minB: bigint, to: string, deadline: bigint): TxCall {
  if (liquidity <= 0n) throw new Error('Nothing to withdraw.');
  if (isWeth(p.a) || isWeth(p.b)) {
    const [tok, min, ethMin] = isWeth(p.a) ? [poolToken(p.b), minB, minA] : [poolToken(p.a), minA, minB];
    return { to: AERO_ROUTER, value: '0x0', data: SEL.removeLiquidityETH + word(tok.address) + word(p.stable) + word(liquidity) + word(min) + word(ethMin) + word(to) + word(deadline) };
  }
  return {
    to: AERO_ROUTER, value: '0x0',
    data: SEL.removeLiquidity + word(poolToken(p.a).address) + word(poolToken(p.b).address) + word(p.stable) + word(liquidity) + word(minA) + word(minB) + word(to) + word(deadline),
  };
}

export const claimFeesCall = (p: PoolDef): TxCall => ({ to: p.address, value: '0x0', data: SEL.claimFees });

/** Splits an ABI result into its 32-byte words. */
export function words(hex: string): bigint[] {
  const h = hex.replace(/^0x/, '');
  const out: bigint[] = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt('0x' + h.slice(i, i + 64)));
  return out;
}

// ------------------------------------------------------------------- maths

/** Reserves keyed by the pool's a/b order (the contract reports token0/token1). */
export function reservesAB(p: PoolDef, r0: bigint, r1: bigint): { a: bigint; b: bigint } {
  const [t0] = sorted(p);
  return t0.address.toLowerCase() === poolToken(p.a).address.toLowerCase() ? { a: r0, b: r1 } : { a: r1, b: r0 };
}

/** How much of the other token goes with `amount`, at the pool's current ratio. */
export function pairAmount(amount: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (reserveIn <= 0n) throw new Error('This pool is empty.');
  return (amount * reserveOut) / reserveIn;
}

/** At least this much, given a slippage allowance in basis points. */
export const atLeast = (x: bigint, slippageBps: number) => (x * BigInt(10_000 - slippageBps)) / 10_000n;

/** The tokens behind `lp` LP tokens. */
export function underlying(lp: bigint, supply: bigint, ra: bigint, rb: bigint): { a: bigint; b: bigint } {
  if (supply <= 0n) return { a: 0n, b: 0n };
  return { a: (lp * ra) / supply, b: (lp * rb) / supply };
}

/**
 * Yearly fee return estimated from the last 24 hours: volume × fee ÷ liquidity × 365.
 * It changes every day; null when the numbers are missing.
 */
export function feeApr(volume24: number, feeBps: number, tvl: number): number | null {
  if (!(tvl > 0) || !(volume24 >= 0) || !(feeBps >= 0)) return null;
  return ((volume24 * feeBps) / 10_000 / tvl) * 365 * 100;
}

/**
 * Compared with just holding what was deposited: value of the position now
 * minus the value the deposited tokens would have now. Negative is
 * impermanent loss (before fees).
 */
export function vsHolding(now: { a: number; b: number }, deposited: { a: number; b: number }, price: { a: number; b: number }): number {
  return (now.a - deposited.a) * price.a + (now.b - deposited.b) * price.b;
}

// ---------------------------------------------------- deposits on this device

/** What this account put into each pool (token units), kept on the device to compare with holding. */
export interface Deposit { a: number; b: number }
const KEY = (account: string) => `collective.lp.v1.${account.toLowerCase()}`;

export function loadDeposits(storage: Pick<Storage, 'getItem'>, account: string): Record<string, Deposit> {
  try { return JSON.parse(storage.getItem(KEY(account)) ?? '{}') as Record<string, Deposit>; } catch { return {}; }
}

/** Adds a deposit, or (with `fraction` of the position withdrawn) scales it down. */
export function recordDeposit(storage: Pick<Storage, 'getItem' | 'setItem'>, account: string, pool: string, change: { add?: Deposit; withdrawFraction?: number }) {
  const all = loadDeposits(storage, account);
  const cur = all[pool] ?? { a: 0, b: 0 };
  let next = cur;
  if (change.add) next = { a: cur.a + change.add.a, b: cur.b + change.add.b };
  if (change.withdrawFraction !== undefined) {
    const keep = Math.max(0, 1 - change.withdrawFraction);
    next = { a: cur.a * keep, b: cur.b * keep };
  }
  if (next.a <= 0 && next.b <= 0) delete all[pool]; else all[pool] = next;
  storage.setItem(KEY(account), JSON.stringify(all));
}

// ------------------------------------------------------------- reading Base

/** eth_call batches against Base's public node (10 a request, its limit). */
export async function ethCalls(calls: { to: string; data: string; from?: string }[], f: typeof fetch = fetch): Promise<(string | null)[]> {
  const out: (string | null)[] = [];
  for (let i = 0; i < calls.length; i += 10) {
    const chunk = calls.slice(i, i + 10);
    const res = await f(BASE_RPC, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map((c, j) => ({ jsonrpc: '2.0', id: j, method: 'eth_call', params: [c.from ? { from: c.from, to: c.to, data: c.data } : { to: c.to, data: c.data }, 'latest'] }))),
    });
    if (!res.ok) throw new Error(res.status === 429 ? 'Base is busy; trying again shortly.' : `Base returned ${res.status}`);
    const body = (await res.json()) as { id: number; result?: string }[] | { error?: unknown };
    if (!Array.isArray(body)) throw new Error('Base is busy; trying again shortly.');
    const byId = new Map(body.map((r) => [r.id, r.result ?? null]));
    chunk.forEach((_, j) => out.push(byId.get(j) ?? null));
  }
  return out;
}

export interface PoolState {
  def: PoolDef;
  ra: bigint; rb: bigint; supply: bigint; feeBps: number;
  /** From GeckoTerminal; 0 when unavailable. */
  tvl: number; volume24: number; priceA: number; priceB: number;
  apr: number | null;
}

interface GtPool { attributes?: { address?: string; reserve_in_usd?: string; volume_usd?: { h24?: string }; base_token_price_usd?: string; quote_token_price_usd?: string }; relationships?: { base_token?: { data?: { id?: string } } } }

/** Market numbers for the pools from GeckoTerminal's free API. */
export function parseGtPools(body: { data?: GtPool[] }): Map<string, { tvl: number; volume24: number; prices: Map<string, number> }> {
  const out = new Map<string, { tvl: number; volume24: number; prices: Map<string, number> }>();
  for (const g of body.data ?? []) {
    const a = g.attributes;
    if (!a?.address) continue;
    const def = POOLS.find((p) => p.address === a.address!.toLowerCase());
    if (!def) continue;
    const baseAddr = (g.relationships?.base_token?.data?.id ?? '').replace(/^base_/, '').toLowerCase();
    const [ta, tb] = [poolToken(def.a), poolToken(def.b)];
    const base = Number(a.base_token_price_usd), quote = Number(a.quote_token_price_usd);
    const prices = new Map<string, number>();
    if (baseAddr === ta.address.toLowerCase()) { prices.set(def.a, base); prices.set(def.b, quote); }
    else if (baseAddr === tb.address.toLowerCase()) { prices.set(def.b, base); prices.set(def.a, quote); }
    out.set(def.address, { tvl: Number(a.reserve_in_usd) || 0, volume24: Number(a.volume_usd?.h24) || 0, prices });
  }
  return out;
}

/** Reserves, supply and fee from Base; liquidity, volume and prices from GeckoTerminal. */
export async function fetchPools(f: typeof fetch = fetch): Promise<PoolState[]> {
  const calls = POOLS.flatMap((p) => [
    { to: p.address, data: SEL.getReserves }, { to: p.address, data: SEL.totalSupply }, { to: AERO_FACTORY, data: feeCall(p) },
  ]);
  const [chain, gt] = await Promise.all([
    ethCalls(calls, f),
    f(`https://api.geckoterminal.com/api/v2/networks/base/pools/multi/${POOLS.map((p) => p.address).join(',')}`, { headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : { data: [] })).then(parseGtPools).catch(() => new Map()),
  ]);
  return POOLS.map((def, i) => {
    const [r0, r1] = words(chain[i * 3] ?? '0x');
    const { a: ra, b: rb } = reservesAB(def, r0 ?? 0n, r1 ?? 0n);
    const supply = words(chain[i * 3 + 1] ?? '0x')[0] ?? 0n;
    const feeBps = Number(words(chain[i * 3 + 2] ?? '0x')[0] ?? 0n);
    const m = gt.get(def.address);
    const tvl = m?.tvl ?? 0, volume24 = m?.volume24 ?? 0;
    return { def, ra, rb, supply, feeBps, tvl, volume24, priceA: m?.prices.get(def.a) ?? 0, priceB: m?.prices.get(def.b) ?? 0, apr: m ? feeApr(volume24, feeBps, tvl) : null };
  });
}
