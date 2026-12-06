// Earnings breakdown from GET /v1/credits/earnings, plus a helper that
// fills in the days with no work so a chart shows a continuous range.

export interface EarningsRow { key: string; label?: string; kind?: string; status?: string; credits: number; jobs: number; tokens: number }

export interface Earnings {
  days: number;
  credits: number;
  jobs: number;
  tokens: number;
  by_day: EarningsRow[];
  by_worker: EarningsRow[];
  by_model: EarningsRow[];
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** One row per UTC day from (today - days + 1) to today, zero where nothing was earned. */
export function dailySeries(e: Pick<Earnings, 'days' | 'by_day'>, today = new Date()): EarningsRow[] {
  const have = new Map(e.by_day.map((r) => [r.key, r]));
  const end = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const out: EarningsRow[] = [];
  for (let i = e.days - 1; i >= 0; i--) {
    const key = isoDay(new Date(end - i * 86_400_000));
    out.push(have.get(key) ?? { key, credits: 0, jobs: 0, tokens: 0 });
  }
  return out;
}

/** Credits are integers in the ledger; show them with thousands separators. */
export const formatCredits = (n: number) => Math.round(n).toLocaleString('en-US');
