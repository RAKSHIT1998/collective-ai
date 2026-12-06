import { dailySeries, formatCredits } from '../src/core/earnings';

test('dailySeries fills missing days and keeps order', () => {
  const s = dailySeries({ days: 4, by_day: [{ key: '2026-12-04', credits: 7, jobs: 1, tokens: 20 }] }, new Date('2026-12-06T10:00:00Z'));
  expect(s.map((r) => r.key)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
  expect(s.map((r) => r.credits)).toEqual([0, 7, 0, 0]);
});

test('dailySeries crosses month boundaries in UTC', () => {
  const s = dailySeries({ days: 3, by_day: [] }, new Date('2027-01-01T23:59:00Z'));
  expect(s.map((r) => r.key)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
});

test('formatCredits', () => {
  expect(formatCredits(1234567)).toBe('1,234,567');
});
