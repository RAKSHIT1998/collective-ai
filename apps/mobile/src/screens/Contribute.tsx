// Contribute: enroll your own GPU/CPU server as a worker and see its real,
// coordinator-measured stats. Phone contribution is not implemented yet and
// this screen says so rather than showing a toggle that does nothing.
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, RefreshControl, ScrollView, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError } from '../core/api';
import { useApp } from '../state/AppState';
import { Badge, Button, Card, EmptyState, ErrorBanner, SectionTitle } from '../ui/components';
import { radius, space, type, useTheme } from '../ui/theme';

interface Worker {
  id: string; name: string; kind: string; status: string; region: string; online: boolean;
  jobs_completed: number; jobs_failed: number; leases_expired: number; observed_tokens_per_sec: number; reliability: number;
  last_heartbeat_at: string | null; credits_earned: number; thermal_state: string; active_jobs: number; models: string[];
}

export function Contribute() {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  const [workers, setWorkers] = useState<Worker[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [token, setToken] = useState<{ token: string; expires_at: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!app.user) return;
    try {
      setWorkers((await app.api.myWorkers()).data as Worker[]);
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not load your workers.');
    }
  }, [app.api, app.user]);
  useEffect(() => { void load(); }, [load]);

  if (!app.user) {
    return (
      <View style={{ flex: 1, backgroundColor: c.bg, justifyContent: 'center' }}>
        <EmptyState title="Contribute compute" body="Sign in from the Profile tab to connect a server and earn credits when it answers requests." />
      </View>
    );
  }

  const cmd = token
    ? `COLLECTIVE_COORDINATOR_URL=${app.api.baseUrl} \\\nCOLLECTIVE_ENROLLMENT_TOKEN=${token.token} \\\n  collective-worker register`
    : '';

  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }}
      contentContainerStyle={{ padding: space.lg, paddingTop: insets.top + space.lg, paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}>
      <Text style={[type.title, { color: c.text }]}>Contribute</Text>
      <Text style={[type.small, { color: c.textMuted, marginTop: 4 }]}>Run the Collective worker on a computer you control. It connects out to the coordinator, never accepts inbound connections, and runs only verified models.</Text>
      {err ? <View style={{ marginTop: space.md }}><ErrorBanner message={err} onRetry={load} /></View> : null}

      <SectionTitle>Your workers</SectionTitle>
      {workers === null ? <Text style={[type.small, { color: c.textMuted }]}>Loading…</Text> : workers.length === 0 ? (
        <Card><Text style={[type.small, { color: c.textMuted }]}>No workers yet. Create an enrollment token below to connect one.</Text></Card>
      ) : workers.map((w) => (
        <Card key={w.id} style={{ marginBottom: space.md }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
            <Text style={[type.heading, { color: c.text, flex: 1 }]} numberOfLines={1}>{w.name}</Text>
            <Badge label={w.online ? 'ONLINE' : w.status.toUpperCase()} tone={w.online ? 'success' : w.status === 'active' ? 'neutral' : 'warning'} />
          </View>
          <Text style={[type.small, { color: c.textMuted, marginTop: 2 }]}>
            {w.kind === 'gpu_server' ? 'Server' : w.kind}{w.region ? ` · ${w.region}` : ''} · {w.active_jobs} active · reliability {Math.round(w.reliability * 100)}%{w.thermal_state && w.thermal_state !== 'unknown' ? ` · ${w.thermal_state}` : ''}
          </Text>
          {w.models?.length ? <Text style={[type.caption, { color: c.textFaint, marginTop: 2 }]} numberOfLines={2}>{w.models.join(', ')}</Text> : null}
          <View style={{ flexDirection: 'row', marginTop: space.md }}>
            {[
              ['Completed', String(w.jobs_completed)],
              ['Failed', String(w.jobs_failed)],
              ['Speed', w.observed_tokens_per_sec > 0 ? `${w.observed_tokens_per_sec.toFixed(1)} tok/s` : '—'],
              ['Earned', `${w.credits_earned.toLocaleString()} cr`],
            ].map(([k, v]) => (
              <View key={k} style={{ flex: 1 }}>
                <Text style={[type.caption, { color: c.textFaint }]}>{k}</Text>
                <Text style={[type.body, { color: c.text }]}>{v}</Text>
              </View>
            ))}
          </View>
          <Text style={[type.caption, { color: c.textFaint, marginTop: space.sm }]}>
            {w.last_heartbeat_at ? `Last heartbeat ${new Date(w.last_heartbeat_at).toLocaleString()}` : 'Never connected'} · measured by the coordinator
          </Text>
        </Card>
      ))}

      <SectionTitle>Connect a server</SectionTitle>
      <Card>
        <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>
          Tokens are single-use and expire after 24 hours. The worker generates its own Ed25519 key; the private key never leaves that machine.
        </Text>
        {token ? (
          <>
            <View style={{ backgroundColor: c.codeBg, borderRadius: radius.md, padding: space.md, borderWidth: 1, borderColor: c.border }}>
              <Text style={[type.mono, { color: c.text }]} selectable>{cmd}</Text>
            </View>
            <Text style={[type.caption, { color: c.textFaint, marginTop: 6 }]}>Expires {new Date(token.expires_at).toLocaleString()}</Text>
            <Button title="Copy command" variant="secondary" style={{ marginTop: space.md }} onPress={async () => { await Clipboard.setStringAsync(cmd); app.toast('Copied'); }} />
          </>
        ) : (
          <Button title="Create enrollment token" loading={busy} onPress={async () => {
            const create = async () => {
              setBusy(true);
              try {
                setToken(await app.api.enrollmentToken('mobile-app'));
              } catch (e) {
                if (e instanceof ApiError && e.code === 'contribution_consent_required') return askConsent();
                setErr(e instanceof ApiError ? e.message : 'Could not create a token.');
              } finally {
                setBusy(false);
              }
            };
            const askConsent = () => Alert.alert(
              'Contribute compute?',
              'Your server will process other people’s requests, so it will see their prompts and answers. You agree not to log or retain them. Electricity and hardware wear are your cost; you earn credits for completed work. You can revoke a worker at any time.',
              [{ text: 'Cancel', style: 'cancel' }, { text: 'I agree', onPress: async () => {
                try {
                  const { current_policy_version } = await app.api.consents();
                  await app.api.recordConsent('compute_contribution', true, current_policy_version);
                  await create();
                } catch (e) {
                  setErr(e instanceof ApiError ? e.message : 'Could not record consent.');
                }
              } }],
            );
            await create();
          }} />
        )}
      </Card>

      <SectionTitle>This phone</SectionTitle>
      <Card>
        <Badge label="NOT AVAILABLE YET" tone="warning" />
        <Text style={[type.small, { color: c.textMuted, marginTop: space.sm }]}>
          Using this phone as a worker isn’t built yet. When it is, it will be off by default, run only while charging on Wi-Fi within the limits you set, and stop when the phone gets warm. Nothing runs in the background today.
        </Text>
      </Card>
    </ScrollView>
  );
}
