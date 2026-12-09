// The market: things people offer for sale, as signed public events
// (kind "listing", channel = category). Buyers contact the seller with an
// encrypted message; payment is between the two of them, optionally to a
// Solana address in the listing. Relays check the same rules as
// network/community (Go).
import { CommunityEvent, CommunityIdentity, signEvent, verifyEvent } from './community';

export const MARKET_CATEGORIES = ['electronics', 'fashion', 'home', 'vehicles', 'books', 'art', 'services', 'digital', 'sports', 'other'] as const;
export type MarketCategory = (typeof MARKET_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<MarketCategory, string> = {
  electronics: 'Electronics', fashion: 'Fashion', home: 'Home & garden', vehicles: 'Vehicles', books: 'Books',
  art: 'Art & crafts', services: 'Services', digital: 'Digital goods', sports: 'Sports & outdoors', other: 'Other',
};

export const CURRENCIES = ['USD', 'EUR', 'INR', 'GBP', 'SOL', 'USDC', 'ETH'] as const;

export interface Listing {
  title: string;
  description?: string;
  /** Decimal string, e.g. "12.50". */
  price: string;
  currency: string;
  /** Hashes of public photo blobs (up to 4). */
  images?: string[];
  /** Coarse place typed by the seller (a city); never GPS. */
  area?: string;
  condition?: string;
  /** Solana address the seller wants paid to. */
  pay?: string;
  /** Base (0x…) address the seller wants paid to, in USDC or ETH. */
  pay_base?: string;
}

export interface MarketItem {
  event: CommunityEvent;
  category: MarketCategory;
  listing: Listing;
}

const PRICE_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,9})?$/;
const CURRENCY_RE = /^[A-Z]{3,5}$/;
export const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const BASE_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const len = (s: string | undefined) => [...(s ?? '')].length;

export const isCategory = (c: string): c is MarketCategory => (MARKET_CATEGORIES as readonly string[]).includes(c);

/** Why a listing would be refused, or null when it is fine. */
export function listingProblem(category: string, l: Listing): string | null {
  if (!isCategory(category)) return 'Choose a category.';
  const t = len(l.title.trim());
  if (t === 0) return 'Give it a title.';
  if (t > 100) return 'Keep the title under 100 characters.';
  if (len(l.description) > 2000) return 'Keep the description under 2000 characters.';
  if (!PRICE_RE.test(l.price)) return 'Write the price as a number, like 25 or 12.50.';
  if (!CURRENCY_RE.test(l.currency)) return 'Choose a currency.';
  if ((l.images ?? []).length > 4 || (l.images ?? []).some((h) => !HASH_RE.test(h))) return 'Up to 4 photos.';
  if (len(l.area) > 60) return 'Keep the area short (a city is enough).';
  if (len(l.condition) > 30) return 'Keep the condition short.';
  if (l.pay && !SOLANA_ADDRESS_RE.test(l.pay)) return 'That payment address is not a Solana address.';
  if (l.pay_base && (!BASE_ADDRESS_RE.test(l.pay_base) || /^0x0{40}$/.test(l.pay_base))) return 'That payment address is not a Base address.';
  return null;
}

export function listingEvent(id: CommunityIdentity, category: MarketCategory, l: Listing, nowSec: number): CommunityEvent {
  const clean: Listing = { title: l.title.trim(), price: l.price.trim(), currency: l.currency };
  if (l.description?.trim()) clean.description = l.description.trim();
  if (l.images?.length) clean.images = l.images;
  if (l.area?.trim()) clean.area = l.area.trim();
  if (l.condition?.trim()) clean.condition = l.condition.trim();
  if (l.pay) clean.pay = l.pay;
  if (l.pay_base) clean.pay_base = l.pay_base;
  const problem = listingProblem(category, clean);
  if (problem) throw new Error(problem);
  return signEvent(id, { kind: 'listing', channel: category, created_at: nowSec, content: JSON.stringify(clean) });
}

/** The listing in a verified event, or null if it breaks the rules. */
export function parseListing(e: CommunityEvent): MarketItem | null {
  if (e.kind !== 'listing' || !e.channel || !verifyEvent(e)) return null;
  try {
    const l = JSON.parse(e.content) as Listing;
    if (typeof l.title !== 'string' || typeof l.price !== 'string' || typeof l.currency !== 'string') return null;
    if (listingProblem(e.channel, l)) return null;
    return { event: e, category: e.channel as MarketCategory, listing: l };
  } catch {
    return null;
  }
}

/** "1,250.00 USD"-style display (the number as written, grouped). */
export function formatPrice(l: Pick<Listing, 'price' | 'currency'>): string {
  if (l.price === '0') return 'Free';
  const [whole, frac] = l.price.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped}${frac ? `.${frac}` : ''} ${l.currency}`;
}
