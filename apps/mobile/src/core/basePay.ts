// Paying people on Base, in USDC or ETH, straight from the payer's wallet to
// the address the seller or creator published (listing `pay_base`, profile
// `wallet_base`). Nothing passes through Collective. When the site is built
// with a fee address, Collective's 0.1% is a separate transfer on top of the
// payment, shown before the wallet asks; the payee always gets the full amount.
import type { Listing } from './market';
import type { Token } from './swap';
import { FEE_BPS, feeConfig, feeOf, isAddress, isNative, parseUnits, tokenBySymbol } from './swap';

export const PAY_ASSETS = ['USDC', 'ETH'] as const;
export type PayAsset = (typeof PAY_ASSETS)[number];
export const payToken = (a: PayAsset): Token => tokenBySymbol(a)!;

/** A valid, non-zero Base address, or null. */
export const baseAddress = (s: unknown): string | null => (typeof s === 'string' && isAddress(s) && !/^0x0{40}$/.test(s) ? s : null);

export interface Charge {
  asset: PayAsset;
  /** Base units; null when the buyer has to type the amount (price in a currency we can't convert). */
  amount: bigint | null;
  /** How the price became this amount, for the buyer to see. */
  note: string;
}

/** What a listing asks for on Base, or null when the seller gave no Base address. */
export function listingCharge(l: Pick<Listing, 'price' | 'currency' | 'pay_base'>): Charge | null {
  if (!baseAddress(l.pay_base)) return null;
  if (l.currency === 'USDC' || l.currency === 'ETH') {
    return { asset: l.currency, amount: parseUnits(l.price, payToken(l.currency).decimals), note: `The listed price, ${l.price} ${l.currency}.` };
  }
  if (l.currency === 'USD') {
    return { asset: 'USDC', amount: parseUnits(l.price, 6), note: `Priced in USD: paid as the same number of USDC (a dollar stablecoin, 1 USDC ≈ 1 USD).` };
  }
  return { asset: 'USDC', amount: null, note: `Priced in ${l.currency}: agree the amount with the seller, then enter it.` };
}

/** An ERC-20 transfer(to, amount). */
export const transferData = (to: string, amount: bigint) =>
  '0xa9059cbb' + to.replace(/^0x/, '').toLowerCase().padStart(64, '0') + amount.toString(16).padStart(64, '0');

export interface Call { to: string; data: string; value: string }

/**
 * The transactions a payment needs: the payment itself, then Collective's fee
 * (when one is configured). Each is a plain transfer the wallet shows.
 */
export function paymentCalls(asset: PayAsset, payee: string, amount: bigint, feeReceiver: string | null | undefined): { calls: Call[]; fee: bigint } {
  if (!baseAddress(payee)) throw new Error('That is not a Base address.');
  if (amount <= 0n) throw new Error('Enter an amount.');
  const t = payToken(asset);
  const transfer = (to: string, v: bigint): Call => (isNative(t) ? { to, data: '0x', value: '0x' + v.toString(16) } : { to: t.address, data: transferData(to, v), value: '0x0' });
  const cfg = feeConfig(feeReceiver);
  const fee = cfg ? feeOf(amount, FEE_BPS) : 0n;
  const calls = [transfer(payee, amount)];
  if (cfg && fee > 0n) calls.push(transfer(cfg.receiver, fee));
  return { calls, fee };
}
