// Predictions, for points only. Anyone can ask a yes/no question (kind
// "predict"), anyone can stake points on an answer ("bet"), and the
// question's author settles it ("resolve"). Points are a game score: they
// can't be bought, sold, cashed out or sent to anyone, and no money is
// involved anywhere.
//
// Relays only store the signed events (and refuse late bets, answers by
// anyone but the author, and deletions: network/community and the relay's
// predictions.go). Every client works out the same odds, balances and
// leaderboards from them with the rules below, so no server keeps the
// score and nobody can change it.
//
// Scoring, per season (a calendar month, UTC):
// - everyone starts with START points;
// - the first bet of each UTC day adds DAILY_BONUS points first;
// - a bet counts if it is dated from the question's creation to before it
//   closes, and the bettor had the points at that moment (events are
//   replayed in time order, so this is the same for everyone);
// - when the author answers, the winning side shares the losing side's
//   points in proportion to their stakes, and gets its stakes back. A
//   "void" answer, or a question nobody took the other side of, refunds
//   every stake. Unanswered questions keep their stakes locked.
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
  const problem = predictionProblem(category, clean, nowSec);
  if (problem) throw new Error(problem);
  return signEvent(id, { kind: 'predict', channel: category, created_at: nowSec, content: JSON.stringify(clean) });
}

export function betEvent(id: CommunityIdentity, predictionId: string, side: Side, points: number, nowSec: number): CommunityEvent {
  if (!Number.isInteger(points) || points < 1 || points > MAX_BET) throw new Error(`Bet 1 to ${MAX_BET} points.`);
  return signEvent(id, { kind: 'bet', channel: side, reply_to: predictionId, created_at: nowSec, content: String(points) });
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

export interface Market {
  event: CommunityEvent;
  category: PredictCategory;
  prediction: Prediction;
  bets: Bet[];
  yes: number;
  no: number;
  bettors: number;
  outcome?: Outcome;
  answer?: CommunityEvent;
}

export interface Player {
  pubkey: string;
  balance: number;
  /** Points in questions not answered yet. */
  locked: number;
  wins: number;
  losses: number;
  bets: number;
  /** Net points won (payouts minus stakes) on answered questions. */
  profit: number;
  biggestWin: number;
  days: Set<number>;
  /** Consecutive UTC days with a bet, ending today or yesterday. */
  streak: number;
  badges: string[];
}

export interface Board {
  season: ReturnType<typeof seasonOf>;
  markets: Market[];
  players: Map<string, Player>;
  /** Players by total points (balance + locked), highest first. */
  ranking: Player[];
}

/** Chance of "yes" the pool implies, 0–100, smoothed so one bet can't swing it to 0 or 100. */
export const yesChance = (m: Pick<Market, 'yes' | 'no'>) => Math.round(((m.yes + 50) / (m.yes + m.no + 100)) * 100);

/** What a winning stake would return if the pool stayed as it is now. */
export function potentialPayout(m: Pick<Market, 'yes' | 'no'>, side: Side, points: number): number {
  const win = (side === 'yes' ? m.yes : m.no) + points;
  const lose = side === 'yes' ? m.no : m.yes;
  return lose === 0 ? points : points + Math.floor((points * lose) / win);
}

/**
 * Replays signed events into the season's markets, balances and ranking.
 * Unverified and invalid events are ignored, so every client that sees the
 * same events gets the same result.
 */
export function buildBoard(events: CommunityEvent[], nowSec: number, seasonAt = nowSec): Board {
  const season = seasonOf(seasonAt);
  const uniq = new Map<string, CommunityEvent>();
  for (const e of events) if (!uniq.has(e.id) && (e.kind === 'predict' || e.kind === 'bet' || e.kind === 'resolve') && verifyEvent(e)) uniq.set(e.id, e);
  const all = [...uniq.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));

  const markets = new Map<string, Market>();
  for (const e of all) {
    const p = e.kind === 'predict' ? parsePrediction(e) : null;
    if (p) markets.set(e.id, { event: e, category: e.channel as PredictCategory, prediction: p, bets: [], yes: 0, no: 0, bettors: 0 });
  }
  const players = new Map<string, Player>();
  const player = (k: string): Player => {
    let p = players.get(k);
    if (!p) players.set(k, (p = { pubkey: k, balance: START, locked: 0, wins: 0, losses: 0, bets: 0, profit: 0, biggestWin: 0, days: new Set(), streak: 0, badges: [] }));
    return p;
  };
  const inSeason = (t: number) => t >= season.start && t < season.end;
  const flags = new Map<string, Set<string>>();
  const flag = (k: string, b: string) => { let s = flags.get(k); if (!s) flags.set(k, (s = new Set())); s.add(b); };

  for (const e of all) {
    const m = e.reply_to ? markets.get(e.reply_to) : undefined;
    if (!m) continue;
    if (e.kind === 'bet') {
      if (!inSeason(e.created_at) || m.outcome) continue;
      const side = e.channel as Side;
      const points = POINTS_RE.test(e.content) ? Number(e.content) : 0;
      if ((side !== 'yes' && side !== 'no') || !points || points > MAX_BET) continue;
      const bet: Bet = { event: e, side, points, counted: false };
      m.bets.push(bet);
      if (e.created_at < m.event.created_at || e.created_at >= m.prediction.closes) { bet.why = 'made after bets closed'; continue; }
      const pl = player(e.pubkey);
      const day = Math.floor(e.created_at / DAY);
      if (!pl.days.has(day)) { pl.days.add(day); pl.balance += DAILY_BONUS; }
      if (points > pl.balance) { bet.why = 'more points than the bettor had'; continue; }
      const before = { yes: m.yes, no: m.no };
      bet.counted = true;
      pl.balance -= points; pl.locked += points; pl.bets++;
      if (!m.bets.some((b) => b !== bet && b.counted && b.event.pubkey === e.pubkey)) m.bettors++;
      m[side] += points;
      if (points >= 1000) flag(e.pubkey, 'High roller');
      if (yesChance(before) <= 30 && side === 'yes' || yesChance(before) >= 70 && side === 'no') flag(e.pubkey + ':' + e.id, 'contrarian');
    } else if (e.kind === 'resolve') {
      if (m.outcome || e.pubkey !== m.event.pubkey || e.created_at < m.prediction.closes) continue;
      const outcome = e.channel as Outcome;
      if (outcome !== 'yes' && outcome !== 'no' && outcome !== 'void') continue;
      m.outcome = outcome; m.answer = e;
      const counted = m.bets.filter((b) => b.counted);
      const refund = outcome === 'void' || m.yes === 0 || m.no === 0;
      const win = outcome === 'yes' ? m.yes : m.no;
      const lose = outcome === 'yes' ? m.no : m.yes;
      for (const b of counted) {
        const pl = player(b.event.pubkey);
        pl.locked -= b.points;
        b.payout = refund ? b.points : b.side === outcome ? b.points + Math.floor((b.points * lose) / win) : 0;
        pl.balance += b.payout;
        if (refund) continue;
        pl.profit += b.payout - b.points;
        if (b.side === outcome) {
          pl.wins++;
          pl.biggestWin = Math.max(pl.biggestWin, b.payout - b.points);
          if (flags.get(b.event.pubkey + ':' + b.event.id)?.has('contrarian')) flag(b.event.pubkey, 'Against the crowd');
        } else pl.losses++;
      }
    }
  }

  const today = Math.floor(nowSec / DAY);
  for (const pl of players.values()) {
    let d = pl.days.has(today) ? today : today - 1;
    while (pl.days.has(d)) { pl.streak++; d--; }
    const b = [...(flags.get(pl.pubkey) ?? [])];
    if (pl.streak >= 3) b.unshift(pl.streak >= 7 ? '7-day streak' : '3-day streak');
    if (pl.wins >= 5 && pl.wins / (pl.wins + pl.losses) >= 0.6) b.unshift('Sharp');
    pl.badges = b;
  }
  const ranking = [...players.values()].sort((a, b) => b.balance + b.locked - (a.balance + a.locked) || b.wins - a.wins || (a.pubkey < b.pubkey ? -1 : 1));
  return { season, markets: [...markets.values()], players, ranking };
}

/** A title for the top of the leaderboard (shown only to players with at least one win). */
export function title(rank: number): string | null {
  return rank === 1 ? 'Oracle' : rank <= 3 ? 'Seer' : rank <= 10 ? 'Sharp caller' : null;
}

export const isEventId = (s: string) => ID_RE.test(s);
