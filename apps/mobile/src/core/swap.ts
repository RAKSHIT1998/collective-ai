// Token swaps on Base from the person's own wallet, routed by KyberSwap's
// public aggregator. Collective never holds anyone's funds or keys: the
// wallet signs one transaction that sends the tokens to KyberSwap's router,
// which swaps them across Base's exchanges and pays the result straight back
// to the wallet. Collective's fee (shown before every swap) is taken by the
// router in the same transaction and sent to the address the site was built
// with; with no address configured there is no fee.
//
// This module has no browser or network code beyond `fetch`, so it can be
// tested on its own; the wallet calls live in the web app (lib/swapView).

export const BASE_CHAIN_ID = 8453;
export const BASE_CHAIN_HEX = '0x2105';
export const BASE_RPC = 'https://mainnet.base.org';
export const BASE_EXPLORER = 'https://basescan.org';
export const KYBER_API = 'https://aggregator-api.kyberswap.com/base/api/v1';
/** KyberSwap's MetaAggregationRouterV2 on Base. A built swap to any other contract is refused. */
export const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
/** The address KyberSwap uses for the chain's own coin (ETH). */
export const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
/** Collective's fee: 10 basis points = 0.1% of what is swapped. */
export const FEE_BPS = 10;
/** ETH kept back by "Max" to pay for the transaction itself. */
export const GAS_RESERVE = 300_000_000_000_000n; // 0.0003 ETH

export interface Token { symbol: string; name: string; address: string; decimals: number }
/** Tokens offered. Symbols and decimals were read from each contract on Base. */
export const TOKENS: Token[] = [
  { symbol: 'ETH', name: 'Ether', address: NATIVE, decimals: 18 },
  { symbol: 'USDC', name: 'USD Coin', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
  { symbol: 'USDT', name: 'Tether USD', address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', decimals: 6 },
  { symbol: 'DAI', name: 'Dai', address: '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', decimals: 18 },
  { symbol: 'WETH', name: 'Wrapped Ether', address: '0x4200000000000000000000000000000000000006', decimals: 18 },
  { symbol: 'cbBTC', name: 'Coinbase Wrapped BTC', address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8 },
  { symbol: 'cbETH', name: 'Coinbase Wrapped Staked ETH', address: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', decimals: 18 },
  { symbol: 'AERO', name: 'Aerodrome', address: '0x940181a94A35A4569E4529A3CDfB74e38FD98631', decimals: 18 },
  { symbol: 'VIRTUAL', name: 'Virtual Protocol', address: '0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b', decimals: 18 },
  { symbol: 'WELL', name: 'Moonwell', address: '0xA88594D404727625A9437C3f886C7643872296AE', decimals: 18 },
  { symbol: 'BRETT', name: 'Brett', address: '0x532f27101965dd16442E59d40670FaF5eBB142E4', decimals: 18 },
  { symbol: 'DEGEN', name: 'Degen', address: '0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed', decimals: 18 },
  { symbol: 'ZORA', name: 'Zora', address: '0x1111111111166b7FE7bd91427724B487980aFc69', decimals: 18 },
];
export const tokenBySymbol = (s: string) => TOKENS.find((t) => t.symbol === s);
export const isNative = (t: Token) => t.address.toLowerCase() === NATIVE.toLowerCase();

export const isAddress = (s: string | undefined | null): s is string => !!s && /^0x[0-9a-fA-F]{40}$/.test(s);
export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The fee settings for a fee receiver: none (and a 0% fee) unless it is a valid, non-zero address. */
export function feeConfig(receiver: string | undefined | null): { receiver: string; bps: number } | null {
  if (!isAddress(receiver) || /^0x0{40}$/.test(receiver)) return null;
  return { receiver, bps: FEE_BPS };
}

// ------------------------------------------------------------------ amounts

/** "1.5" with 6 decimals → 1500000n. Null for anything that isn't a plain positive decimal or has too many decimals. */
export function parseUnits(text: string, decimals: number): bigint | null {
  const s = text.trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) return null;
  return BigInt((whole || '0') + frac.padEnd(decimals, '0'));
}

/** 1500000n with 6 decimals → "1.5"; at most `maxFrac` decimals, rounded down. */
export function formatUnits(v: bigint, decimals: number, maxFrac = 6): string {
  const neg = v < 0n; if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, '0').slice(0, Math.min(maxFrac, decimals)).replace(/0+$/, '');
  return (neg ? '-' : '') + whole.toLocaleString('en') + (frac ? '.' + frac : '');
}

/** Collective's fee on an input amount, rounded down as the router does. */
export const feeOf = (amountIn: bigint, bps: number) => (amountIn * BigInt(bps)) / 10_000n;
/** The least the swap may pay out at a slippage limit, in basis points. */
export const minOut = (amountOut: bigint, slippageBps: number) => (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
/** What "Max" may spend: all of a token, or ETH less a reserve for the transaction. */
export const spendable = (t: Token, balance: bigint) => (isNative(t) ? (balance > GAS_RESERVE ? balance - GAS_RESERVE : 0n) : balance);

// ------------------------------------------------------------- ERC-20 calls

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
export const balanceOfData = (owner: string) => '0x70a08231' + word(owner);
export const allowanceData = (owner: string, spender: string) => '0xdd62ed3e' + word(owner) + word(spender);
export const approveData = (spender: string, amount: bigint) => '0x095ea7b3' + word(spender) + word(amount.toString(16));
/** A uint256 return value ("0x" alone, from a contract with no code, is 0). */
export const decodeUint = (hex: string) => (hex && hex !== '0x' ? BigInt(hex.slice(0, 66)) : 0n);

// -------------------------------------------------------------- KyberSwap

export interface RouteSummary {
  tokenIn: string; amountIn: string; amountInUsd: string;
  tokenOut: string; amountOut: string; amountOutUsd: string;
  gas: string; gasUsd: string;
  extraFee?: { feeAmount: string; chargeFeeBy: string; isInBps: boolean; feeReceiver: string };
  route: { exchange: string }[][];
  [k: string]: unknown;
}
export interface Quote { summary: RouteSummary; router: string; at: number }
export interface Built { amountIn: string; amountOut: string; data: string; routerAddress: string; transactionValue: string; gasUsd?: string }

export function quoteUrl(from: Token, to: Token, amountIn: bigint, fee: { receiver: string; bps: number } | null): string {
  const q = new URLSearchParams({ tokenIn: from.address, tokenOut: to.address, amountIn: amountIn.toString(), gasInclude: 'true' });
  if (fee) {
    q.set('feeAmount', String(fee.bps)); q.set('isInBps', 'true');
    q.set('chargeFeeBy', 'currency_in'); q.set('feeReceiver', fee.receiver);
  }
  return `${KYBER_API}/routes?${q}`;
}

const HEADERS = { 'x-client-id': 'collective' };

async function kyber<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...HEADERS, ...(init?.body ? { 'content-type': 'application/json' } : {}) } });
  let body: { code?: number; message?: string; data?: T } = {};
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || body.code !== 0 || !body.data) {
    const msg = body.message ?? `HTTP ${res.status}`;
    throw new Error(/route not found|no route/i.test(msg) ? 'No route for this pair and amount right now.' : `KyberSwap: ${msg}`);
  }
  return body.data;
}

export async function getQuote(from: Token, to: Token, amountIn: bigint, fee: { receiver: string; bps: number } | null): Promise<Quote> {
  const d = await kyber<{ routeSummary: RouteSummary; routerAddress: string }>(quoteUrl(from, to, amountIn, fee));
  const err = checkQuote(d.routeSummary, d.routerAddress, from, to, amountIn, fee);
  if (err) throw new Error(err);
  return { summary: d.routeSummary, router: d.routerAddress, at: Date.now() };
}

/** A quote must be for what was asked, with Collective's fee exactly as configured, on the known router. */
export function checkQuote(s: RouteSummary, router: string, from: Token, to: Token, amountIn: bigint, fee: { receiver: string; bps: number } | null): string | null {
  if (!sameAddress(router, KYBER_ROUTER)) return 'Unexpected router in the quote; not swapping.';
  if (!sameAddress(s.tokenIn, from.address) || !sameAddress(s.tokenOut, to.address) || s.amountIn !== amountIn.toString()) return 'The quote is not for this swap.';
  const f = s.extraFee;
  if (fee) {
    if (!f || f.feeAmount !== String(fee.bps) || !f.isInBps || f.chargeFeeBy !== 'currency_in' || !sameAddress(f.feeReceiver, fee.receiver)) return 'The quote does not carry the expected fee.';
  } else if (f && f.feeAmount !== '0' && f.feeAmount !== '') return 'The quote carries an unexpected fee.';
  return null;
}

export async function buildSwap(q: Quote, wallet: string, slippageBps: number): Promise<Built> {
  return kyber<Built>(`${KYBER_API}/route/build`, {
    method: 'POST',
    body: JSON.stringify({
      routeSummary: q.summary, sender: wallet, recipient: wallet, slippageTolerance: slippageBps,
      deadline: Math.floor(Date.now() / 1000) + 20 * 60, source: 'collective',
    }),
  });
}

/**
 * Checks a built transaction before the wallet is asked to sign it: the known
 * router, the amount quoted, ETH sent only when swapping ETH, and an expected
 * payout no lower than the minimum the person was shown.
 */
export function checkBuilt(b: Built, q: Quote, from: Token, shownMin: bigint): string | null {
  if (!sameAddress(b.routerAddress, KYBER_ROUTER)) return 'Unexpected router; not swapping.';
  if (b.amountIn !== q.summary.amountIn) return 'The swap amount changed; not swapping.';
  if (!/^0x[0-9a-fA-F]{8,}$/.test(b.data)) return 'The swap transaction is malformed.';
  const value = BigInt(b.transactionValue || '0');
  if (isNative(from) ? value !== BigInt(q.summary.amountIn) : value !== 0n) return 'The swap would send the wrong amount of ETH; not swapping.';
  if (BigInt(b.amountOut) < shownMin) return 'The price moved below your minimum. Get a new quote.';
  return null;
}

/** The exchanges a route goes through, de-duplicated. */
export const venues = (s: RouteSummary) => [...new Set(s.route.flat().map((h) => h.exchange))];
/** How much value is lost between in and out (USD), as a fraction; negative is a gain. */
export function valueLoss(s: RouteSummary): number | null {
  const a = Number(s.amountInUsd), b = Number(s.amountOutUsd);
  return a > 0 && b > 0 ? (a - b) / a : null;
}
