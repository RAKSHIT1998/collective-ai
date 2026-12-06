// Contribute: enroll your own GPU/CPU server as a worker and see its real,
// coordinator-measured stats, or let this phone answer requests while the
// screen is open (foreground only, charging + Wi-Fi by default).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Platform, RefreshControl, ScrollView, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError } from '../core/api';
import type { MobileWorker, WorkerIdentity, WorkerStats } from '../core/mobileWorker';
import { ContributionLimits, defaultLimits } from '../core/contributionGate';
import { accelerationLabel, gpuReadyQuant } from '../core/acceleration';
import { acceleration } from '../native/localLlm';
import { enrollPhone, forgetIdentity, startPhoneWorker, storedIdentity } from '../native/phoneWorker';
import { installed } from '../native/modelStore';
import { EarningsCard } from './EarningsCard';
import { useApp } from '../state/AppState';
import { Badge, Button, Card, EmptyState, ErrorBanner, SectionTitle, Segmented, ToggleRow } from '../ui/components';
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
  const [refreshKey, setRefreshKey] = useState(0);
  const [phoneId, setPhoneId] = useState<WorkerIdentity | null>(null);
  const [limits, setLimits] = useState<ContributionLimits>(defaultLimits);
  const [phoneModel, setPhoneModel] = useState<string | null>(null);
  const [phoneStats, setPhoneStats] = useState<WorkerStats | null>(null);
  const workerRef = useRef<MobileWorker | null>(null);
  const limitsRef = useRef(limits);
  limitsRef.current = limits;

  useEffect(() => { void storedIdentity(app.api.primaryUrl).then(setPhoneId); }, [app.api.baseUrl]);
  const stopPhone = useCallback(async () => {
    const w = workerRef.current;
    workerRef.current = null;
    if (w) await w.stop();
  }, []);
  // Foreground only: leaving the app stops contributing; nothing runs in the background.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => { if (st !== 'active') void stopPhone(); });
    return () => { sub.remove(); void stopPhone(); };
  }, [stopPhone]);
  // GPU-ready models first: on Android only Q4_0/Q6_K run on the phone GPU.
  const installedModels = app.models.filter((m) => installed(m.id))
    .sort((a, b) => Number(gpuReadyQuant(Platform.OS, b.quantization)) - Number(gpuReadyQuant(Platform.OS, a.quantization)));
  const chosenInfo = (id: string | null) => app.models.find((m) => m.id === id);
  const chosenModel = phoneModel ?? installedModels[0]?.id ?? null;

  // Recording consent is required before any worker (server or phone) can be enrolled.
  const withConsent = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'contribution_consent_required') {
        Alert.alert(
          'Contribute compute?',
          'Your device will process other people’s requests, so it will see their prompts and answers. You agree not to log or retain them. Electricity and hardware wear are your cost; you earn credits for completed work. You can revoke a worker at any time.',
          [{ text: 'Cancel', style: 'cancel' }, { text: 'I agree', onPress: async () => {
            try {
              const { current_policy_version } = await app.api.consents();
              await app.api.recordConsent('compute_contribution', true, current_policy_version);
              await fn();
            } catch (e2) {
              setErr(e2 instanceof ApiError ? e2.message : (e2 as Error).message);
            }
          } }],
        );
      } else {
        setErr(e instanceof ApiError ? e.message : (e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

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
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); setRefreshKey((k) => k + 1); await load(); setRefreshing(false); }} />}>
      <Text style={[type.title, { color: c.text }]}>Contribute</Text>
      <Text style={[type.small, { color: c.textMuted, marginTop: 4 }]}>Run the Collective worker on a computer you control. It connects out to the coordinator, never accepts inbound connections, and runs only verified models.</Text>
      {err ? <View style={{ marginTop: space.md }}><ErrorBanner message={err} onRetry={load} /></View> : null}

      <EarningsCard api={app.api} refreshKey={refreshKey} />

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
          {w.status !== 'revoked' ? (
            <Button title="Revoke" variant="danger" style={{ marginTop: space.sm, alignSelf: 'flex-start', minHeight: 32 }} onPress={() => Alert.alert(
              `Revoke ${w.name}?`, 'It can no longer receive work or report results. A job it is running is reassigned when its lease runs out. Earned credits stay yours.',
              [{ text: 'Cancel', style: 'cancel' }, { text: 'Revoke', style: 'destructive', onPress: async () => {
                try {
                  await app.api.revokeWorker(w.id);
                  if (phoneId?.workerId === w.id) { await stopPhone(); await forgetIdentity(); setPhoneId(null); setPhoneStats(null); }
                  await load();
                } catch (e) {
                  setErr(e instanceof ApiError ? e.message : 'Could not revoke the worker.');
                }
              } }],
            )} />
          ) : null}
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
          <Button title="Create enrollment token" loading={busy} onPress={withConsent(async () => { setToken(await app.api.enrollmentToken('mobile-app')); })} />
        )}
      </Card>

      <SectionTitle>This phone</SectionTitle>
      <Card>
        <View style={{ flexDirection: 'row', gap: 6, marginBottom: space.sm }}>
          <Badge label={phoneStats?.state === 'working' ? 'ANSWERING' : phoneStats && phoneStats.state !== 'stopped' ? phoneStats.state.toUpperCase() : phoneId ? 'ENROLLED' : 'OFF'}
            tone={phoneStats?.state === 'working' || phoneStats?.state === 'idle' ? 'success' : phoneStats?.state === 'error' ? 'warning' : 'neutral'} />
          <Badge label="FOREGROUND ONLY" tone="neutral" />
        </View>
        <Text style={[type.small, { color: c.textMuted }]}>
          While this screen is open and the conditions below hold, this phone answers shared requests with a model you have downloaded and verified. It stops as soon as you leave the app, unplug, leave Wi-Fi or the battery drops; an interrupted answer is handed to another worker. Nothing runs in the background.
        </Text>
        {!phoneId ? (
          <Button title="Enroll this phone" style={{ marginTop: space.md }} loading={busy} onPress={withConsent(async () => {
            const { token: t } = await app.api.enrollmentToken('this-phone');
            setPhoneId(await enrollPhone(app.api.primaryUrl, t, app.device?.model ?? 'My phone'));
            app.toast('Phone enrolled');
            await load();
          })} />
        ) : (
          <>
            <ToggleRow title="Only while charging" value={limits.requireCharging} onChange={(v) => setLimits({ ...limits, requireCharging: v })} />
            <ToggleRow title="Only on Wi-Fi" value={limits.requireWifi} onChange={(v) => setLimits({ ...limits, requireWifi: v })} />
            <Text style={[type.caption, { color: c.textMuted, marginTop: space.sm, marginBottom: 6 }]}>Minimum battery</Text>
            <Segmented options={[{ value: '30', label: '30%' }, { value: '50', label: '50%' }, { value: '80', label: '80%' }]}
              value={String(limits.minBatteryPct)} onChange={(v) => setLimits({ ...limits, minBatteryPct: Number(v) })} />
            <Text style={[type.caption, { color: c.textMuted, marginTop: space.md, marginBottom: 6 }]}>Model to serve</Text>
            {installedModels.length ? (
              <>
                <Segmented options={installedModels.slice(0, 3).map((m) => ({ value: m.id, label: `${m.name.split(' ').slice(0, 2).join(' ')}${gpuReadyQuant(Platform.OS, m.quantization) ? ' · GPU' : ''}` }))}
                  value={chosenModel ?? ''} onChange={setPhoneModel} />
                {chosenModel && !gpuReadyQuant(Platform.OS, chosenInfo(chosenModel)?.quantization ?? '') ? (
                  <Text style={[type.caption, { color: c.textMuted, marginTop: 6 }]}>This model runs mostly on the CPU here. For the phone GPU, download a model marked "(GPU)" (Q4_0) in the Models tab.</Text>
                ) : null}
              </>
            ) : <Text style={[type.small, { color: c.textMuted }]}>Download a model in the Models tab first. Models marked "(GPU)" run on the phone's GPU.</Text>}
            {phoneStats && phoneStats.state !== 'stopped' ? (
              <>
                <Text style={[type.small, { color: c.text, marginTop: space.md }]}>{phoneStats.detail}</Text>
                <Text style={[type.caption, { color: c.textFaint, marginTop: 2 }]}>This session: {phoneStats.jobsCompleted} answered · {phoneStats.jobsFailed} handed back · {phoneStats.tokensGenerated} tokens</Text>
                <Text style={[type.caption, { color: c.textFaint, marginTop: 2 }]}>Runs on: {accelerationLabel(acceleration())}{phoneStats.lastTokensPerSecond ? ` · last answer ${phoneStats.lastTokensPerSecond.toFixed(1)} tok/s` : ''}</Text>
                <Button title="Stop contributing" variant="secondary" style={{ marginTop: space.md }} onPress={async () => { await stopPhone(); setPhoneStats(null); void load(); }} />
              </>
            ) : (
              <Button title="Contribute now" style={{ marginTop: space.md }} disabled={!chosenModel} loading={busy} onPress={async () => {
                if (!chosenModel || !phoneId) return;
                setBusy(true);
                try {
                  workerRef.current = await startPhoneWorker({ identity: phoneId, modelSlug: chosenModel, limits: () => limitsRef.current, onStats: setPhoneStats });
                } catch (e) {
                  setErr((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }} />
            )}
            <Button title="Remove this phone as a worker" variant="danger" style={{ marginTop: space.sm }} onPress={async () => {
              await stopPhone();
              try {
                await app.api.revokeWorker(phoneId.workerId);
              } catch (e) {
                if (!(e instanceof ApiError && e.status === 404)) return setErr(e instanceof ApiError ? e.message : 'Could not revoke the worker.');
              }
              await forgetIdentity();
              setPhoneId(null);
              setPhoneStats(null);
              app.toast('Phone removed as a worker');
              void load();
            }} />
          </>
        )}
      </Card>
    </ScrollView>
  );
}
