import { randomBytes } from 'crypto';
import { newIdentity } from '../src/core/community';
import {
  DAILY_BONUS, START, betEvent, buildBoard, buyEvent, lmsrPrice, parseTrade, portfolio, potentialPayout, predictionEvent, predictionProblem, proceedsFor,
  resolveEvent, seasonOf, sellEvent, sharesFor, title, total, yesChance,
} from '../src/core/predict';

const random = (n: number) => new Uint8Array(randomBytes(n));
const T = Date.UTC(2026, 11, 7, 1, 0, 0) / 1000; // 7 Dec 2026, 01:00 UTC

describe('predictions (points only)', () => {
  const oracle = newIdentity(random);
  const ann = newIdentity(random);
  const ben = newIdentity(random);
  const cat = newIdentity(random);
  const q = { q: 'Will Bitcoin be above $90,000 at 00:00 UTC tomorrow? (test)', closes: T + 3600, resolves: T + 7200, rule: 'CoinGecko USD price', oracle: { feed: 'coingecko' as const, asset: 'bitcoin', op: 'above' as const, value: '90000' } };

  it('checks questions with the relay rules', () => {
    expect(predictionProblem('crypto', q, T)).toBeNull();
    expect(predictionProblem('casino', q, T)).toMatch('category');
    expect(predictionProblem('crypto', { ...q, closes: T + 10 }, T)).toMatch('minute');
    expect(predictionProblem('crypto', { ...q, resolves: q.closes - 1 }, T)).toMatch('after bets close');
    expect(predictionProblem('crypto', { ...q, oracle: { ...q.oracle, op: 'beats' as const } }, T)).toMatch('price rule');
    expect(() => betEvent(ann, 'a'.repeat(64), 'yes', 0, T)).toThrow();
    expect(() => betEvent(ann, 'a'.repeat(64), 'yes', 10001, T)).toThrow();
  });

  it('replays bets into odds, payouts, balances and a ranking', () => {
    const p = predictionEvent(oracle, 'crypto', q, T);
    const evs = [
      p,
      betEvent(ann, p.id, 'yes', 300, T + 10),
      betEvent(ben, p.id, 'no', 100, T + 20),
      betEvent(cat, p.id, 'no', 200, T + 30),
      betEvent(cat, p.id, 'yes', 5000, T + 40), // more than Cat has: ignored
      betEvent(ben, p.id, 'yes', 50, T + 3600), // at the close: ignored
      resolveEvent(ann, p.id, 'no', 'not the author', T + 3700), // ignored
    ];
    let b = buildBoard(evs, T + 100);
    const m = b.markets[0];
    expect([m.yes, m.no, m.bettors]).toEqual([300, 300, 3]);
    expect(yesChance(m)).toBe(50);
    expect(potentialPayout(m, 'yes', 100)).toBe(100 + Math.floor((100 * 300) / 400));
    expect(m.bets.filter((x) => !x.counted).map((x) => x.why)).toEqual(['more points than the bettor had', 'made after bets closed']);
    expect(b.players.get(ann.pubkey)).toMatchObject({ balance: START + DAILY_BONUS - 300, locked: 300 });
    expect(m.outcome).toBeUndefined();

    // The author answers "yes": Ann takes the 300 points of the "no" side.
    evs.push(resolveEvent(oracle, p.id, 'yes', 'CoinGecko: $91,020', T + 7300));
    evs.push(resolveEvent(oracle, p.id, 'no', 'second answer: ignored', T + 7400));
    b = buildBoard(evs.reverse(), T + 8000); // order of arrival doesn't matter
    expect(b.markets[0].outcome).toBe('yes');
    const ann1 = b.players.get(ann.pubkey)!;
    expect(ann1).toMatchObject({ balance: START + DAILY_BONUS + 300, locked: 0, wins: 1, profit: 300 });
    expect(b.players.get(cat.pubkey)).toMatchObject({ balance: START + DAILY_BONUS - 200, losses: 1, profit: -200 });
    expect(b.ranking[0].pubkey).toBe(ann.pubkey);
    expect(title(1)).toBe('Oracle');
    // Points are neither created nor destroyed by a settled question.
    const total = [...b.players.values()].reduce((s, x) => s + x.balance + x.locked, 0);
    expect(total).toBe(3 * (START + DAILY_BONUS));
  });

  it('refunds void questions and one-sided pools', () => {
    const p1 = predictionEvent(oracle, 'fun', { ...q, oracle: undefined, rule: 'test' }, T);
    const p2 = predictionEvent(oracle, 'fun', { ...q, q: 'Second test question?', oracle: undefined, rule: 'test' }, T + 1);
    const b = buildBoard([
      p1, p2,
      betEvent(ann, p1.id, 'yes', 100, T + 10), betEvent(ben, p1.id, 'no', 100, T + 11),
      betEvent(ann, p2.id, 'no', 400, T + 12),
      resolveEvent(oracle, p1.id, 'void', 'cancelled', T + 3600),
      resolveEvent(oracle, p2.id, 'yes', 'nobody on the other side', T + 3601),
    ], T + 4000);
    expect(b.players.get(ann.pubkey)!.balance).toBe(START + DAILY_BONUS);
    expect(b.players.get(ben.pubkey)!.balance).toBe(START + DAILY_BONUS);
  });

  it('pays a daily bonus once a day and counts streaks', () => {
    const p = predictionEvent(oracle, 'fun', { ...q, oracle: undefined, rule: 'test', closes: T + 5 * 86400, resolves: T + 5 * 86400 }, T);
    const evs = [p, ...[0, 1, 2].map((d) => betEvent(ann, p.id, 'yes', 10, T + d * 86400 + 5)), betEvent(ann, p.id, 'yes', 10, T + 2 * 86400 + 9)];
    const pl = buildBoard(evs, T + 2 * 86400 + 60).players.get(ann.pubkey)!;
    expect(pl.balance).toBe(START + 3 * DAILY_BONUS - 40);
    expect(pl.streak).toBe(3);
    expect(pl.badges).toContain('3-day streak');
  });

  it('resets each calendar month', () => {
    expect(seasonOf(T)).toMatchObject({ start: Date.UTC(2026, 11, 1) / 1000, end: Date.UTC(2027, 0, 1) / 1000, label: 'December 2026' });
    const p = predictionEvent(oracle, 'fun', { ...q, oracle: undefined, rule: 'test' }, T);
    const b = buildBoard([p, betEvent(ann, p.id, 'yes', 10, T + 5)], T, Date.UTC(2027, 0, 2) / 1000);
    expect(b.players.size).toBe(0);
  });
});

describe('market-maker questions (LMSR, points only)', () => {
  const asker = newIdentity(random);
  const ann = newIdentity(random);
  const ben = newIdentity(random);
  const q = { q: 'Will the market maker work? (test)', closes: T + 3600, resolves: T + 3600, rule: 'test', market: 'lmsr' as const, b: 100 };
  const M = 1e6;

  it('prices shares and gives back the same points when sold straight away', () => {
    const got = sharesFor(100, 0, 0, 'yes', 100 * M);
    // Spending 100 at b=100 from 50/50: shares = 100·ln(2e − 1) ≈ 148.0
    expect(got / M).toBeCloseTo(100 * Math.log(2 * Math.E - 1), 5);
    expect(lmsrPrice(100, got / M, 0)).toBeCloseTo((2 * Math.E - 1) / (2 * Math.E), 7);
    const back = proceedsFor(100, got, 0, 'yes', got);
    expect(back).toBeLessThanOrEqual(100 * M);
    expect(100 * M - back).toBeLessThan(3); // rounding only, in the market maker's favour
    expect(sharesFor(100, 0, 0, 'no', 100 * M)).toBe(got); // symmetric
  });

  it('replays trades: prices, limits, selling, answers and the portfolio', () => {
    const p = predictionEvent(asker, 'fun', q, T);
    const annBuy = sharesFor(100, 0, 0, 'yes', 200 * M);
    const evs = [
      p,
      buyEvent(ann, p.id, 'yes', 200, annBuy, T + 10),
      buyEvent(ben, p.id, 'yes', 50, 1e12, T + 20), // limit can't be met: ignored
      buyEvent(ben, p.id, 'no', 100, 0, T + 30),
      sellEvent(ben, p.id, 'yes', 5 * M, 0, T + 40), // Ben holds no YES: ignored
      sellEvent(ann, p.id, 'yes', Math.floor(annBuy / 4), 0, T + 50),
      betEvent(ann, p.id, 'yes', 10, T + 60), // pool bet on a market-maker question: ignored
    ];
    let b = buildBoard(evs, T + 100);
    let m = b.markets[0];
    expect(m.kind).toBe('lmsr');
    expect(m.trades.map((t) => t.counted)).toEqual([true, false, true, false, true]);
    expect(m.trades[1].why).toMatch('limit');
    expect(m.bets).toHaveLength(0);
    expect(m.history).toHaveLength(4);
    // Ben's NO buy outweighs Ann's YES (about 327 NO shares to 262 YES), then Ann sells a quarter.
    expect(m.price).toBeCloseTo(lmsrPrice(100, m.qYes / M, m.qNo / M), 12);
    expect(m.qNo / M).toBeGreaterThan(320);
    expect(m.qNo / M).toBeLessThan(335);
    expect(m.price).toBeLessThan(0.5);
    expect(yesChance(m)).toBe(Math.round(m.price * 100));
    const annNow = b.players.get(ann.pubkey)!;
    const pf = portfolio(b, ann.pubkey, T + 100);
    expect(pf).toHaveLength(1);
    expect(pf[0].yes).toBeCloseTo((annBuy - Math.floor(annBuy / 4)) / M, 6);
    expect(pf[0].status).toBe('open');
    expect(annNow.balance).toBeCloseTo(START + DAILY_BONUS - 200 + pf[0].received, 6);
    expect(annNow.holdings).toBeCloseTo(pf[0].value, 1);

    // YES wins: Ann's remaining shares pay 1 point each; Ben's NO shares pay nothing.
    evs.push(resolveEvent(asker, p.id, 'yes', 'test', T + 3600));
    b = buildBoard([...evs].reverse(), T + 4000);
    m = b.markets[0];
    const ann2 = b.players.get(ann.pubkey)!;
    const ben2 = b.players.get(ben.pubkey)!;
    expect(ann2.balance).toBeCloseTo(START + DAILY_BONUS - 200 + pf[0].received + pf[0].yes, 5);
    expect(ann2.wins).toBe(1);
    expect(ben2).toMatchObject({ balance: START + DAILY_BONUS - 100, losses: 1, profit: -100, holdings: 0 });
    const done = portfolio(b, ann.pubkey, T + 4000)[0];
    expect(done.status).toBe('answered');
    expect(done.pnl).toBeCloseTo(ann2.profit, 5);
    // The market maker can lose at most b·ln 2 points.
    const minted = [...b.players.values()].reduce((s, x) => s + total(x), 0) - 2 * (START + DAILY_BONUS);
    expect(minted).toBeLessThanOrEqual(100 * Math.LN2 + 1e-6);
  });

  it('void refunds what each person put in, net', () => {
    const p = predictionEvent(asker, 'fun', q, T);
    const b = buildBoard([p, buyEvent(ann, p.id, 'no', 300, 0, T + 5), resolveEvent(asker, p.id, 'void', 'cancelled', T + 3600)], T + 4000);
    expect(b.players.get(ann.pubkey)).toMatchObject({ balance: START + DAILY_BONUS, wins: 0, losses: 0 });
  });

  it('refuses trades on pool questions and checks liquidity', () => {
    const pool = predictionEvent(asker, 'fun', { ...q, market: undefined, b: undefined }, T);
    const b = buildBoard([pool, buyEvent(ann, pool.id, 'yes', 10, 0, T + 5)], T + 10);
    expect(b.players.size).toBe(0);
    expect(predictionProblem('fun', { ...q, b: 49 }, T)).toMatch('Liquidity');
    expect(predictionProblem('fun', { ...q, market: undefined }, T)).toMatch('Liquidity');
    expect(parseTrade('{"buy":5,"sell":"1"}')).toBeNull();
    expect(parseTrade('{"sell":"1.5","min":"0.25"}')).toEqual({ buy: 0, sell: 1.5e6, min: 0.25e6 });
  });
});
