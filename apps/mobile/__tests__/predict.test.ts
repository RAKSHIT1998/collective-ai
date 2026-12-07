import { randomBytes } from 'crypto';
import { newIdentity } from '../src/core/community';
import {
  DAILY_BONUS, START, betEvent, buildBoard, potentialPayout, predictionEvent, predictionProblem, resolveEvent, seasonOf, title, yesChance,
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
