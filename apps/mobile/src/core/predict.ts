// Predictions, for points only. Anyone can ask a yes/no question (kind
// "predict") and the question's author settles it ("resolve"). Points are
// a game score: they can't be bought, sold, cashed out or sent to anyone,
// and no money is involved anywhere.
//
// Two kinds of question:
// - Market-maker questions (`market: "lmsr"`, the default for new ones):
//   people buy and sell YES or NO shares ("trade") against an automated
//   market maker using the logarithmic market scoring rule with liquidity
//   b. The price of a YES share is the chance the market gives YES, from
//   0 to 1 point; each share of the right answer pays 1 point. Shares can
//   be sold back at the current price at any time before bets close.
// - Pool questions (older ones): stakes ("bet") go into a YES and a NO pool
//   and the winners split the losers' points.
//
// Relays only store the signed events (and refuse late or backdated
// trades and bets, answers by anyone but the author, and deletions:
// network/community and the relay's predictions.go). Every client works
// out the same prices, balances and leaderboards from them with the rules
// below, so no server keeps the score and nobody can change it.
//
// Scoring, per season (a calendar month, UTC):
// - everyone starts with START points;
// - the first bet or trade of each UTC day adds DAILY_BONUS points first;
// - a bet or trade counts if it is dated from the question's creation to
//   before it closes, the person had the points (or the shares) at that
//   moment, and the price hadn't moved past the trade's limit (events are
//   replayed in time order, so this is the same for everyone);
// - market-maker answers pay 1 point per winning share; "void" refunds what
//   each person put in net (never less than 0);
// - pool answers: the winning side shares the losing side's points in
//   proportion to their stakes and gets its stakes back. A "void" answer,
//   or a pool nobody took the other side of, refunds every stake.
// All amounts are kept in millionths of a point (integers), rounded down
// in the market maker's favour, so every browser gets the same digits.
import { CommunityEvent, CommunityIdentity, signEvent, verifyEvent } from './community';

export const PREDICT_CATEGORIES = ['crypto', 'sports', 'world', 'tech', 'culture', 'fun'] as const;
export type PredictCategory = (typeof PREDICT_CATEGORIES)[number];
export const PREDICT_LABELS: Record<PredictCategory, string> = {
  crypto: 'Crypto', sports: 'Sports', world: 'World', tech: 'Tech', culture: 'Culture', fun: 'Just for fun',
};

export const START = 1000;
export const DAILY_BONUS = 100;
export const MAX_BET = 10000;
export const MAX_OPEN_SEC = 90 * 86400;
export const MAX_RESOLVE_DELAY_SEC = 30 * 86400;
export const MIN_LIQUIDITY = 50;
export const MAX_LIQUIDITY = 10000;
/** Liquidity for questions people ask: about 200 points move 50% to 73%. */
export const DEFAULT_LIQUIDITY = 200;
const DAY = 86400;

export interface Oracle {
  feed: 'coingecko';
  asset: string;
  op: 'above' | 'beats';
  value?: string;
  vs?: string;
  asset_start?: string;
  vs_start?: string;
}

export interface Prediction {
  q: string;
  closes: number;
  resolves: number;
  rule: string;
  oracle?: Oracle;
  /** "lmsr": shares traded against the market maker; absent: pool betting. */
  market?: 'lmsr';
  /** The market maker's liquidity: bigger moves prices less per point. */
  b?: number;
}

export type Side = 'yes' | 'no';
export type Outcome = Side | 'void';

const PRICE_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,9})?$/;
const COIN_RE = /^[a-z0-9-]{1,40}$/;
const POINTS_RE = /^[1-9][0-9]{0,4}$/;
const ID_RE = /^[0-9a-f]{64}$/;
const len = (s: string) => [...s].length;

export const isPredictCategory = (c: string): c is PredictCategory => (PREDICT_CATEGORIES as readonly string[]).includes(c);

/** Why a question would be refused, or null when it is fine. Same rules as the Go relay. */
export function predictionProblem(category: string, p: Prediction, createdAt: number): string | null {
  if (!isPredictCategory(category)) return 'Choose a category.';
  const q = len(p.q.trim());
  if (q < 5) return 'Ask a question (at least 5 characters).';
  if (q > 200) return 'Keep the question under 200 characters.';
  if (!p.rule.trim()) return 'Say how the answer will be decided.';
  if (len(p.rule) > 500) return 'Keep the rule under 500 characters.';
  if (!Number.isInteger(p.closes) || p.closes < createdAt + 60) return 'Bets must stay open for at least a minute.';
  if (p.closes > createdAt + MAX_OPEN_SEC) return 'Bets can stay open for 90 days at most.';
  if (!Number.isInteger(p.resolves) || p.resolves < p.closes) return 'It can only be answered after bets close.';
  if (p.resolves > p.closes + MAX_RESOLVE_DELAY_SEC) return 'Answer it within 30 days of closing.';
  if (p.market === undefined) { if (p.b !== undefined && p.b !== 0) return 'Liquidity is only for market-maker questions.'; }
  else if (p.market !== 'lmsr') return 'Unknown market type.';
  else if (!Number.isInteger(p.b) || p.b! < MIN_LIQUIDITY || p.b! > MAX_LIQUIDITY) return `Liquidity must be ${MIN_LIQUIDITY} to ${MAX_LIQUIDITY}.`;
  const o = p.oracle;
  if (o) {
    let ok = o.feed === 'coingecko' && COIN_RE.test(o.asset);
    if (o.op === 'above') ok = ok && PRICE_RE.test(o.value ?? '') && !o.vs && !o.asset_start && !o.vs_start;
    else if (o.op === 'beats') ok = ok && !o.value && COIN_RE.test(o.vs ?? '') && o.vs !== o.asset && PRICE_RE.test(o.asset_start ?? '') && PRICE_RE.test(o.vs_start ?? '');
    else ok = false;
    if (!ok) return 'The price rule is not valid.';
  }
  return null;
}

export function predictionEvent(id: CommunityIdentity, category: PredictCategory, p: Prediction, nowSec: number): CommunityEvent {
  const clean: Prediction = { q: p.q.trim(), closes: p.closes, resolves: p.resolves, rule: p.rule.trim() };
  if (p.oracle) clean.oracle = p.oracle;
  if (p.market) { clean.market = p.market; clean.b = p.b; }
  const problem = predictionProblem(category, clean, nowSec);
  if (problem) throw new Error(problem);
  return signEvent(id, { kind: 'predict', channel: category, created_at: nowSec, content: JSON.stringify(clean) });
}

export function betEvent(id: CommunityIdentity, predictionId: string, side: Side, points: number, nowSec: number): CommunityEvent {
  if (!Number.isInteger(points) || points < 1 || points > MAX_BET) throw new Error(`Bet 1 to ${MAX_BET} points.`);
  return signEvent(id, { kind: 'bet', channel: side, reply_to: predictionId, created_at: nowSec, content: String(points) });
}

const SHARES_RE = /^(0|[1-9][0-9]{0,6})(\.[0-9]{1,6})?$/;
/** Millionths as the protocol writes them: "12.5", "0.000001". */
export const microText = (m: number) => (m / 1e6).toFixed(6).replace(/\.?0+$/, '');
const parseMicro = (s: string) => {
  const [w, f = ''] = s.split('.');
  return Number(w) * 1e6 + Number((f + '000000').slice(0, 6));
};

export interface TradeOrder { buy?: number; sell?: string; min?: string }

/** Buys shares of a side for points, accepting at least minShares (millionths). */
export function buyEvent(id: CommunityIdentity, predictionId: string, side: Side, points: number, minShares: number, nowSec: number): CommunityEvent {
  if (!Number.isInteger(points) || points < 1 || points > MAX_BET) throw new Error(`Spend 1 to ${MAX_BET} points.`);
  const t: TradeOrder = { buy: points, min: microText(Math.max(0, Math.floor(minShares))) };
  return signEvent(id, { kind: 'trade', channel: side, reply_to: predictionId, created_at: nowSec, content: JSON.stringify(t) });
}

/** Sells shares (millionths) back to the market maker for at least minPoints (millionths). */
export function sellEvent(id: CommunityIdentity, predictionId: string, side: Side, shares: number, minPoints: number, nowSec: number): CommunityEvent {
  if (!Number.isInteger(shares) || shares < 1 || shares >= 1e13) throw new Error('Choose how many shares to sell.');
  const t: TradeOrder = { sell: microText(shares), min: microText(Math.max(0, Math.floor(minPoints))) };
  return signEvent(id, { kind: 'trade', channel: side, reply_to: predictionId, created_at: nowSec, content: JSON.stringify(t) });
}

/** A trade's order in millionths, or null if it breaks the protocol rules. */
export function parseTrade(content: string): { buy: number; sell: number; min: number } | null {
  try {
    const t = JSON.parse(content) as TradeOrder;
    const buy = t.buy ?? 0;
    if (t.min !== undefined && (typeof t.min !== 'string' || !SHARES_RE.test(t.min))) return null;
    const min = t.min ? parseMicro(t.min) : 0;
    if (buy && t.sell === undefined && Number.isInteger(buy) && buy >= 1 && buy <= MAX_BET) return { buy: buy * 1e6, sell: 0, min };
    if (!buy && typeof t.sell === 'string' && SHARES_RE.test(t.sell)) { const sell = parseMicro(t.sell); return sell > 0 ? { buy: 0, sell, min } : null; }
    return null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------- the market maker
// LMSR: cost C(y, n) = b·ln(e^(y/b) + e^(n/b)); price of YES = e^(y/b) / (e^(y/b) + e^(n/b)).
// y and n are the shares sold of each side, in points (shares) as floats.

const lse = (a: number, c: number) => { const m = Math.max(a, c); return m + Math.log(Math.exp(a - m) + Math.exp(c - m)); };
const cost = (b: number, y: number, n: number) => b * lse(y / b, n / b);
/** The chance of YES the market maker's shares imply, 0–1. */
export const lmsrPrice = (b: number, y: number, n: number) => 1 / (1 + Math.exp((n - y) / b));

/** Shares (millionths, rounded down) a buy of `spend` millionths of points gets. */
export function sharesFor(b: number, yM: number, nM: number, side: Side, spendM: number): number {
  const [mine, other] = side === 'yes' ? [yM / 1e6, nM / 1e6] : [nM / 1e6, yM / 1e6];
  const c2 = cost(b, mine, other) + spendM / 1e6;
  // e^(c2/b) = e^(mine'/b) + e^(other/b)  →  mine' = c2 + b·ln(1 − e^((other − c2)/b))
  const after = c2 + b * Math.log1p(-Math.exp((other - c2) / b));
  return Math.max(0, Math.floor((after - mine) * 1e6));
}

/** Points (millionths, rounded down) selling `shares` millionths returns. */
export function proceedsFor(b: number, yM: number, nM: number, side: Side, sharesM: number): number {
  const [mine, other] = side === 'yes' ? [yM / 1e6, nM / 1e6] : [nM / 1e6, yM / 1e6];
  return Math.max(0, Math.floor((cost(b, mine, other) - cost(b, mine - sharesM / 1e6, other)) * 1e6));
}

export function resolveEvent(id: CommunityIdentity, predictionId: string, outcome: Outcome, evidence: string, nowSec: number): CommunityEvent {
  if (len(evidence) > 500) throw new Error('Keep the evidence under 500 characters.');
  return signEvent(id, { kind: 'resolve', channel: outcome, reply_to: predictionId, created_at: nowSec, content: evidence.trim() });
}

export function parsePrediction(e: CommunityEvent): Prediction | null {
  if (e.kind !== 'predict' || !e.channel) return null;
  try {
    const p = JSON.parse(e.content) as Prediction;
    if (typeof p.q !== 'string' || typeof p.rule !== 'string') return null;
    return predictionProblem(e.channel, p, e.created_at) ? null : p;
  } catch {
    return null;
  }
}

/** The UTC month a time falls in: [start, end). */
export function seasonOf(t: number): { start: number; end: number; label: string } {
  const d = new Date(t * 1000);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
  return { start, end, label: d.toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }) };
}

export interface Bet { event: CommunityEvent; side: Side; points: number; counted: boolean; payout?: number; why?: string }

export interface Trade {
  event: CommunityEvent;
  side: Side;
  kind: 'buy' | 'sell';
  /** Points spent (buy) or received (sell), and shares bought or sold, when it counted. */
  points: number;
  shares: number;
  /** YES price after the trade. */
  price: number;
  counted: boolean;
  why?: string;
}

/** A person's holding in one market-maker question (millionths). */
export interface Position { yes: number; no: number; spent: number; received: number; payout?: number }

export interface Market {
  event: CommunityEvent;
  category: PredictCategory;
  prediction: Prediction;
  /** "lmsr" for market-maker questions, "pool" for the older pool betting. */
  kind: 'lmsr' | 'pool';
  bets: Bet[];
  trades: Trade[];
  /** Pool totals (pool questions). */
  yes: number;
  no: number;
  /** Shares sold of each side (market-maker questions, millionths). */
  qYes: number;
  qNo: number;
  /** Chance of YES now, 0–1. */
  price: number;
  /** The YES price after each counted trade or bet, oldest first (t in seconds). */
  history: { t: number; p: number }[];
  /** Points traded or staked in total. */
  volume: number;
  bettors: number;
  outcome?: Outcome;
  answer?: CommunityEvent;
  /** Each person's holding (market-maker questions). */
  positions: Map<string, Position>;
}

export interface Player {
  pubkey: string;
  balance: number;
  /** Points in pool questions not answered yet. */
  locked: number;
  /** What this person's shares in open market-maker questions would sell for now, about. */
  holdings: number;
  wins: number;
  losses: number;
  bets: number;
  /** Net points won on answered questions. */
  profit: number;
  biggestWin: number;
  days: Set<number>;
  /** Consecutive UTC days with a call, ending today or yesterday. */
  streak: number;
  badges: string[];
}

export const total = (p: Pick<Player, 'balance' | 'locked' | 'holdings'>) => p.balance + p.locked + p.holdings;

export interface Board {
  season: ReturnType<typeof seasonOf>;
  markets: Market[];
  players: Map<string, Player>;
  /** Players by total points (balance + locked + holdings), highest first. */
  ranking: Player[];
}

/** Chance of "yes", 0–100. Pools are smoothed so one bet can't swing it to 0 or 100. */
export const yesChance = (m: Pick<Market, 'yes' | 'no'> & Partial<Pick<Market, 'kind' | 'price'>>) =>
  m.kind === 'lmsr' && m.price !== undefined ? Math.round(m.price * 100) : Math.round(((m.yes + 50) / (m.yes + m.no + 100)) * 100);

/** What a winning pool stake would return if the pool stayed as it is now. */
export function potentialPayout(m: Pick<Market, 'yes' | 'no'>, side: Side, points: number): number {
  const win = (side === 'yes' ? m.yes : m.no) + points;
  const lose = side === 'yes' ? m.no : m.yes;
  return lose === 0 ? points : points + Math.floor((points * lose) / win);
}

const M = 1e6;
const DAY_M = DAILY_BONUS * M;

/**
 * Replays signed events into the season's markets, balances and ranking.
 * Unverified and invalid events are ignored, so every client that sees the
 * same events gets the same result. Amounts in the result are in points.
 */
export function buildBoard(events: CommunityEvent[], nowSec: number, seasonAt = nowSec): Board {
  const season = seasonOf(seasonAt);
  const uniq = new Map<string, CommunityEvent>();
  for (const e of events) if (!uniq.has(e.id) && (e.kind === 'predict' || e.kind === 'bet' || e.kind === 'resolve' || e.kind === 'trade') && verifyEvent(e)) uniq.set(e.id, e);
  const all = [...uniq.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));

  const markets = new Map<string, Market>();
  for (const e of all) {
    const p = e.kind === 'predict' ? parsePrediction(e) : null;
    if (p) {
      markets.set(e.id, {
        event: e, category: e.channel as PredictCategory, prediction: p, kind: p.market === 'lmsr' ? 'lmsr' : 'pool',
        bets: [], trades: [], yes: 0, no: 0, qYes: 0, qNo: 0, price: 0.5, history: [{ t: e.created_at, p: 0.5 }], volume: 0, bettors: 0, positions: new Map(),
      });
    }
  }
  // Internal amounts are millionths of a point.
  type P = Player & { bal: number; lockedM: number; profitM: number; winM: number };
  const players = new Map<string, P>();
  const player = (k: string): P => {
    let p = players.get(k);
    if (!p) {
      players.set(k, (p = { pubkey: k, balance: 0, locked: 0, holdings: 0, wins: 0, losses: 0, bets: 0, profit: 0, biggestWin: 0, days: new Set(), streak: 0, badges: [],
        bal: START * M, lockedM: 0, profitM: 0, winM: 0 }));
    }
    return p;
  };
  const inSeason = (t: number) => t >= season.start && t < season.end;
  const flags = new Map<string, Set<string>>();
  const flag = (k: string, b: string) => { let s = flags.get(k); if (!s) flags.set(k, (s = new Set())); s.add(b); };
  const dailyBonus = (pl: P, t: number) => { const day = Math.floor(t / DAY); if (!pl.days.has(day)) { pl.days.add(day); pl.bal += DAY_M; } };
  const open = (m: Market, t: number) => !m.outcome && t >= m.event.created_at && t < m.prediction.closes;
  const participants = new Map<string, Set<string>>();
  const joined = (m: Market, k: string) => { let s = participants.get(m.event.id); if (!s) participants.set(m.event.id, (s = new Set())); s.add(k); m.bettors = s.size; };

  for (const e of all) {
    const m = e.reply_to ? markets.get(e.reply_to) : undefined;
    if (!m) continue;
    if (e.kind === 'bet' && m.kind === 'pool') {
      if (!inSeason(e.created_at) || m.outcome) continue;
      const side = e.channel as Side;
      const points = POINTS_RE.test(e.content) ? Number(e.content) : 0;
      if ((side !== 'yes' && side !== 'no') || !points || points > MAX_BET) continue;
      const bet: Bet = { event: e, side, points, counted: false };
      m.bets.push(bet);
      if (!open(m, e.created_at)) { bet.why = 'made after bets closed'; continue; }
      const pl = player(e.pubkey);
      dailyBonus(pl, e.created_at);
      if (points * M > pl.bal) { bet.why = 'more points than the bettor had'; continue; }
      const before = yesChance(m);
      bet.counted = true;
      pl.bal -= points * M; pl.lockedM += points * M; pl.bets++;
      joined(m, e.pubkey);
      m[side] += points; m.volume += points;
      m.price = yesChance(m) / 100;
      m.history.push({ t: e.created_at, p: m.price });
      if (points >= 1000) flag(e.pubkey, 'High roller');
      if ((before <= 30 && side === 'yes') || (before >= 70 && side === 'no')) flag(e.pubkey + ':' + m.event.id, 'contrarian');
    } else if (e.kind === 'trade' && m.kind === 'lmsr') {
      if (!inSeason(e.created_at) || m.outcome) continue;
      const side = e.channel as Side;
      const order = parseTrade(e.content);
      if ((side !== 'yes' && side !== 'no') || !order) continue;
      const b = m.prediction.b!;
      const tr: Trade = { event: e, side, kind: order.buy ? 'buy' : 'sell', points: 0, shares: 0, price: m.price, counted: false };
      m.trades.push(tr);
      if (!open(m, e.created_at)) { tr.why = 'made after trading closed'; continue; }
      const pl = player(e.pubkey);
      dailyBonus(pl, e.created_at);
      let pos = m.positions.get(e.pubkey);
      if (order.buy) {
        if (order.buy > pl.bal) { tr.why = 'more points than the trader had'; continue; }
        const got = sharesFor(b, m.qYes, m.qNo, side, order.buy);
        if (got < order.min || got === 0) { tr.why = 'the price moved past the trade’s limit'; continue; }
        const before = m.price;
        pl.bal -= order.buy;
        if (!pos) m.positions.set(e.pubkey, (pos = { yes: 0, no: 0, spent: 0, received: 0 }));
        pos[side] += got; pos.spent += order.buy;
        if (side === 'yes') m.qYes += got; else m.qNo += got;
        tr.points = order.buy / M; tr.shares = got / M;
        if (order.buy >= 1000 * M) flag(e.pubkey, 'High roller');
        if ((side === 'yes' ? before : 1 - before) <= 0.3) flag(e.pubkey + ':' + m.event.id, 'contrarian');
      } else {
        if (!pos || pos[side] < order.sell) { tr.why = 'more shares than the trader had'; continue; }
        const paid = proceedsFor(b, m.qYes, m.qNo, side, order.sell);
        if (paid < order.min) { tr.why = 'the price moved past the trade’s limit'; continue; }
        pl.bal += paid;
        pos[side] -= order.sell; pos.received += paid;
        if (side === 'yes') m.qYes -= order.sell; else m.qNo -= order.sell;
        tr.points = paid / M; tr.shares = order.sell / M;
      }
      tr.counted = true;
      pl.bets++;
      joined(m, e.pubkey);
      m.volume += tr.points;
      m.price = lmsrPrice(b, m.qYes / M, m.qNo / M);
      tr.price = m.price;
      m.history.push({ t: e.created_at, p: m.price });
    } else if (e.kind === 'resolve') {
      if (m.outcome || e.pubkey !== m.event.pubkey || e.created_at < m.prediction.closes) continue;
      const outcome = e.channel as Outcome;
      if (outcome !== 'yes' && outcome !== 'no' && outcome !== 'void') continue;
      m.outcome = outcome; m.answer = e;
      // credit: points paid out now; inM/outM: everything put in and taken out, for the profit.
      const settle = (k: string, credit: number, inM: number, outM: number, wasContrarian: boolean) => {
        const pl = player(k);
        pl.bal += credit;
        if (outcome === 'void') return;
        pl.profitM += outM - inM;
        if (outM > inM) {
          pl.wins++;
          pl.winM = Math.max(pl.winM, outM - inM);
          if (wasContrarian) flag(k, 'Against the crowd');
        } else pl.losses++;
      };
      if (m.kind === 'pool') {
        const refund = outcome === 'void' || m.yes === 0 || m.no === 0;
        const win = outcome === 'yes' ? m.yes : m.no;
        const lose = outcome === 'yes' ? m.no : m.yes;
        for (const bt of m.bets.filter((x) => x.counted)) {
          const pl = player(bt.event.pubkey);
          pl.lockedM -= bt.points * M;
          bt.payout = refund ? bt.points : bt.side === outcome ? bt.points + Math.floor((bt.points * lose) / win) : 0;
          if (refund) { pl.bal += bt.points * M; continue; }
          settle(bt.event.pubkey, bt.payout * M, bt.points * M, bt.payout * M, bt.side === outcome && !!flags.get(bt.event.pubkey + ':' + m.event.id)?.has('contrarian'));
        }
      } else {
        for (const [k, pos] of m.positions) {
          // Void: what was put in, net, comes back (never below 0).
          pos.payout = outcome === 'void' ? Math.max(0, pos.spent - pos.received) : pos[outcome];
          settle(k, pos.payout, pos.spent, pos.received + pos.payout, !!flags.get(k + ':' + m.event.id)?.has('contrarian'));
        }
      }
    }
  }
  return finish(season, markets, players, flags, nowSec);
}

function finish(season: Board['season'], markets: Map<string, Market>, players: Map<string, Player & { bal: number; lockedM: number; profitM: number; winM: number }>,
  flags: Map<string, Set<string>>, nowSec: number): Board {
  const holdings = new Map<string, number>();
  for (const m of markets.values()) {
    if (m.kind !== 'lmsr' || m.outcome) continue;
    for (const [k, pos] of m.positions) holdings.set(k, (holdings.get(k) ?? 0) + (pos.yes * m.price + pos.no * (1 - m.price)) / M);
  }
  const today = Math.floor(nowSec / DAY);
  for (const pl of players.values()) {
    pl.balance = pl.bal / M; pl.locked = pl.lockedM / M; pl.profit = pl.profitM / M; pl.biggestWin = pl.winM / M;
    pl.holdings = Math.floor((holdings.get(pl.pubkey) ?? 0) * 100) / 100;
    let d = pl.days.has(today) ? today : today - 1;
    while (pl.days.has(d)) { pl.streak++; d--; }
    const b = [...(flags.get(pl.pubkey) ?? [])];
    if (pl.streak >= 3) b.unshift(pl.streak >= 7 ? '7-day streak' : '3-day streak');
    if (pl.wins >= 5 && pl.wins / (pl.wins + pl.losses) >= 0.6) b.unshift('Sharp');
    pl.badges = b;
  }
  const ranking = [...players.values()].sort((a, b) => total(b) - total(a) || b.wins - a.wins || (a.pubkey < b.pubkey ? -1 : 1));
  return { season, markets: [...markets.values()], players, ranking };
}

export interface Holding {
  market: Market;
  yes: number;
  no: number;
  /** Points put in and taken out so far. */
  spent: number;
  received: number;
  /** Worth now: what the shares would fetch at the current price (open), or what they paid (answered). */
  value: number;
  /** value + received − spent. */
  pnl: number;
  status: 'open' | 'closed' | 'answered';
}

/** A person's market-maker positions, open ones first. */
export function portfolio(board: Board, pubkey: string, nowSec: number): Holding[] {
  const out: Holding[] = [];
  for (const m of board.markets) {
    const pos = m.kind === 'lmsr' ? m.positions.get(pubkey) : undefined;
    if (!pos) continue;
    const value = m.outcome ? (pos.payout ?? 0) / M : (pos.yes * m.price + pos.no * (1 - m.price)) / M;
    out.push({
      market: m, yes: pos.yes / M, no: pos.no / M, spent: pos.spent / M, received: pos.received / M, value,
      pnl: value + pos.received / M - pos.spent / M, status: m.outcome ? 'answered' : m.prediction.closes <= nowSec ? 'closed' : 'open',
    });
  }
  const rank = { open: 0, closed: 1, answered: 2 };
  return out.sort((a, b) => rank[a.status] - rank[b.status] || b.market.event.created_at - a.market.event.created_at);
}

/** A title for the top of the leaderboard (shown only to players with at least one win). */
export function title(rank: number): string | null {
  return rank === 1 ? 'Oracle' : rank <= 3 ? 'Seer' : rank <= 10 ? 'Sharp caller' : null;
}

export const isEventId = (s: string) => ID_RE.test(s);
