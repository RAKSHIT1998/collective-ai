// What this account's devices earned: totals, a daily chart, and the split
// by device and by model. Figures come from settled jobs on the coordinator.
import React, { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { ApiClient, ApiError } from '../core/api';
import { Earnings, EarningsRow, dailySeries, formatCredits } from '../core/earnings';
import { Card, SectionTitle, Segmented } from '../ui/components';
import { space, type, useTheme } from '../ui/theme';

type Range = '7' | '30' | '90';

export function EarningsCard({ api, refreshKey }: { api: ApiClient; refreshKey: number }) {
  const c = useTheme();
  const [range, setRange] = useState<Range>('30');
  const [data, setData] = useState<Earnings | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.earnings(Number(range)));
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not load earnings.');
    }
  }, [api, range]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const series = data ? dailySeries(data) : [];
  const peak = Math.max(1, ...series.map((d) => d.credits));

  const rows = (list: EarningsRow[], empty: string, describe: (r: EarningsRow) => string) =>
    list.length === 0 ? <Text style={[type.small, { color: c.textMuted }]}>{empty}</Text> : list.map((r) => (
      <View key={r.key} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 6 }}>
        <View style={{ flex: 1 }}>
          <Text style={[type.body, { color: c.text }]} numberOfLines={1}>{r.label || r.key}</Text>
          <Text style={[type.caption, { color: c.textFaint }]}>{describe(r)}</Text>
        </View>
        <Text style={[type.heading, { color: c.text }]}>{formatCredits(r.credits)}</Text>
      </View>
    ));

  return (
    <>
      <SectionTitle>Earnings</SectionTitle>
      <Card>
        <Segmented<Range> value={range} onChange={setRange}
          options={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }]} />
        {err ? <Text style={[type.small, { color: c.danger, marginTop: space.md }]}>{err}</Text> : null}
        {data === null ? <Text style={[type.small, { color: c.textMuted, marginTop: space.md }]}>Loading…</Text> : (
          <>
            <View style={{ flexDirection: 'row', marginTop: space.lg }}>
              {[
                ['Credits', formatCredits(data.credits)],
                ['Jobs', String(data.jobs)],
                ['Tokens', formatCredits(data.tokens)],
              ].map(([label, value]) => (
                <View key={label} style={{ flex: 1 }}>
                  <Text style={[type.caption, { color: c.textFaint }]}>{label}</Text>
                  <Text style={[type.title, { color: c.text }]}>{value}</Text>
                </View>
              ))}
            </View>
            <View accessibilityLabel={`Credits per day over the last ${data.days} days`}
              style={{ flexDirection: 'row', alignItems: 'flex-end', height: 72, gap: 2, marginTop: space.lg }}>
              {series.map((d) => (
                <View key={d.key} style={{ flex: 1, height: Math.max(2, (d.credits / peak) * 72), borderRadius: 2,
                  backgroundColor: d.credits > 0 ? c.accent : c.border }} />
              ))}
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 }}>
              <Text style={[type.caption, { color: c.textFaint }]}>{series[0]?.key.slice(5)}</Text>
              <Text style={[type.caption, { color: c.textFaint }]}>{data.credits > 0 ? `best day ${formatCredits(peak)}` : ''}</Text>
              <Text style={[type.caption, { color: c.textFaint }]}>today</Text>
            </View>
          </>
        )}
      </Card>
      {data ? (
        <>
          <Card style={{ marginTop: space.md }}>
            <Text style={[type.caption, { color: c.textFaint, marginBottom: 4 }]}>BY DEVICE</Text>
            {rows(data.by_worker, 'No completed jobs in this period.', (r) =>
              `${r.kind === 'gpu_server' ? 'Server' : r.kind === 'mobile' ? 'Phone' : r.kind} · ${r.jobs} jobs · ${formatCredits(r.tokens)} tokens${r.status && r.status !== 'active' ? ` · ${r.status}` : ''}`)}
          </Card>
          <Card style={{ marginTop: space.md }}>
            <Text style={[type.caption, { color: c.textFaint, marginBottom: 4 }]}>BY MODEL</Text>
            {rows(data.by_model, 'No completed jobs in this period.', (r) => `${r.key} · ${r.jobs} jobs`)}
          </Card>
          <Text style={[type.caption, { color: c.textFaint, marginTop: space.sm }]}>
            Days are in UTC. Jobs your own devices ran for you count but earn nothing.
          </Text>
        </>
      ) : null}
    </>
  );
}
