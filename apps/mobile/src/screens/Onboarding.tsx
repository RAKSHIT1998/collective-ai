// Seven-step onboarding. Shared inference stays OFF unless the user reads what
// it means and turns it on; that choice is recorded server-side as consent.
import React, { useMemo, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { RoutingPreference } from '../core/routing';
import { fitsInMemory } from '../core/routing';
import { useApp } from '../state/AppState';
import { startDownload, useDownloads } from '../state/downloads';
import { requestNotificationPermission, enableBackgroundChecks } from '../native/background';
import * as modelStore from '../native/modelStore';
import { AuthForm } from './AuthForm';
import { Badge, Button, Card, ErrorBanner, Progress, ToggleRow } from '../ui/components';
import { space, type, useTheme } from '../ui/theme';

const STEPS = 7;

function Bullet({ children }: { children: string }) {
  const c = useTheme();
  return (
    <View style={{ flexDirection: 'row', marginBottom: space.sm }}>
      <Text style={[type.body, { color: c.accent, width: 20 }]}>•</Text>
      <Text style={[type.body, { color: c.textMuted, flex: 1 }]}>{children}</Text>
    </View>
  );
}

export function Onboarding() {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  const dl = useDownloads();
  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<RoutingPreference>('local_only');
  const [understood, setUnderstood] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const wantsShared = mode !== 'local_only';
  const candidates = useMemo(
    () => app.models.filter((m) => m.status === 'approved' && fitsInMemory(m.required_ram_mb, app.device?.totalMemoryMb ?? null)),
    [app.models, app.device],
  );

  const next = () => { setErr(null); setStep((s) => Math.min(STEPS - 1, s + 1)); };
  const back = () => { setErr(null); setStep((s) => Math.max(0, s - 1)); };

  const finish = async (notifications: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      if (wantsShared) {
        if (!app.user) throw new Error('Sign in to use shared inference, or go back and choose “On this device only”.');
        await app.setSharedConsent(true);
      }
      if (notifications && (await requestNotificationPermission())) await enableBackgroundChecks().catch(() => undefined);
      await app.update({ onboarded: true, routing: mode, notifyOnComplete: notifications });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  let body: React.ReactNode;
  let primary: React.ReactNode = <Button title="Continue" onPress={next} />;

  switch (step) {
    case 0:
      body = (
        <>
          <Text style={[type.title, { color: c.text, fontSize: 30 }]}>Collective AI</Text>
          <Text style={[type.body, { color: c.textMuted, marginTop: space.md }]}>
            A private AI assistant that runs on your phone, with an optional network of community-run computers for bigger jobs.
          </Text>
        </>
      );
      primary = <Button title="Get started" onPress={next} />;
      break;
    case 1:
      body = (
        <>
          <Text style={[type.title, { color: c.text }]}>Two ways to run</Text>
          <Card style={{ marginTop: space.lg }}>
            <Badge label="ON THIS DEVICE" tone="success" />
            <Text style={[type.body, { color: c.text, marginTop: space.sm }]}>A model you download runs locally. Works offline. Nothing you type leaves the phone.</Text>
          </Card>
          <Card style={{ marginTop: space.md }}>
            <Badge label="SHARED NETWORK" tone="violet" />
            <Text style={[type.body, { color: c.text, marginTop: space.sm }]}>Your request is sent to a computer run by a network contributor. Faster on older phones; uses credits; needs a connection.</Text>
          </Card>
          <Text style={[type.small, { color: c.textMuted, marginTop: space.lg }]}>The app always shows where each answer was produced, and never switches between the two without asking you.</Text>
        </>
      );
      break;
    case 2:
      body = (
        <>
          <Text style={[type.title, { color: c.text }]}>What “shared” really means</Text>
          <View style={{ marginTop: space.lg }}>
            <Bullet>The contributor’s computer must read your prompt to answer it. Shared requests are encrypted in transit, but they are not end-to-end encrypted.</Bullet>
            <Bullet>Don’t send passwords, health or financial details, or anything confidential to the shared network.</Bullet>
            <Bullet>Contributors agree not to log prompts, but we cannot technically prove a third-party machine complies.</Bullet>
            <Bullet>The coordinator stores the request and answer for your account history until you delete them.</Bullet>
            <Bullet>You can mark any conversation “device only”; it will never be sent to the network.</Bullet>
          </View>
        </>
      );
      break;
    case 3:
      body = (
        <>
          <Text style={[type.title, { color: c.text }]}>Choose your default</Text>
          {([
            ['local_only', 'On this device only', 'Most private. Requires a downloaded model.'],
            ['prefer_local', 'Device first, ask before sharing', 'Uses the network only when you approve it for a message.'],
            ['prefer_shared', 'Shared network first', 'Faster answers; falls back to the device only if you agree.'],
          ] as const).map(([v, t, d]) => (
            <Card key={v} style={{ marginTop: space.md, borderColor: mode === v ? c.accent : c.border, borderWidth: mode === v ? 1.5 : undefined }}>
              <Button title={t} variant={mode === v ? 'primary' : 'secondary'} onPress={() => setMode(v)} />
              <Text style={[type.small, { color: c.textMuted, marginTop: space.sm }]}>{d}</Text>
            </Card>
          ))}
          {wantsShared ? (
            <ToggleRow title="I understand shared requests can be read by the worker that processes them" value={understood} onChange={setUnderstood} />
          ) : null}
        </>
      );
      primary = <Button title="Continue" onPress={next} disabled={wantsShared && !understood} />;
      break;
    case 4:
      body = (
        <>
          <Text style={[type.title, { color: c.text, marginBottom: space.sm }]}>{app.user ? 'You’re signed in' : 'Account'}</Text>
          {app.user ? (
            <Text style={[type.body, { color: c.textMuted }]}>{app.user.email}</Text>
          ) : (
            <>
              <Text style={[type.small, { color: c.textMuted, marginBottom: space.lg }]}>
                {wantsShared ? 'An account is required for shared inference and credits.' : 'Optional. You can chat on this device without an account.'}
              </Text>
              {app.networkError ? <ErrorBanner message={`Can’t reach the coordinator at ${app.api.baseUrl}. ${app.networkError}`} onRetry={app.refresh} /> : <AuthForm onDone={next} />}
            </>
          )}
        </>
      );
      primary = app.user || !wantsShared ? <Button title={app.user ? 'Continue' : 'Skip for now'} variant={app.user ? 'primary' : 'secondary'} onPress={next} /> : null;
      break;
    case 5: {
      const rec = candidates[0];
      const inst = rec ? modelStore.installed(rec.id) : null;
      const d = rec ? dl.get(rec.id) : undefined;
      body = (
        <>
          <Text style={[type.title, { color: c.text }]}>Download a model</Text>
          <Text style={[type.small, { color: c.textMuted, marginTop: space.sm }]}>
            Models are verified against a signed manifest and SHA-256 checksum before they can run.{app.device?.network === 'cellular' ? ' You’re on cellular data.' : ''}
          </Text>
          {app.modelsError ? <View style={{ marginTop: space.lg }}><ErrorBanner message={app.modelsError} onRetry={app.refresh} /></View> : null}
          {rec ? (
            <Card style={{ marginTop: space.lg }}>
              <Text style={[type.heading, { color: c.text }]}>{rec.name}</Text>
              <Text style={[type.small, { color: c.textMuted }]}>{rec.publisher} · {(rec.size_bytes / 1e9).toFixed(2)} GB · {rec.license}</Text>
              <View style={{ height: space.md }} />
              {inst ? <Badge label="INSTALLED AND VERIFIED" tone="success" />
                : d ? (
                  <>
                    {d.phase === 'error' ? <ErrorBanner message={d.error ?? 'Download failed'} /> : <Progress value={d.fraction} />}
                    <Text style={[type.caption, { color: c.textMuted, marginTop: 6 }]}>{d.phase === 'verifying' ? 'Verifying checksum…' : d.phase === 'downloading' ? `${Math.round(d.fraction * 100)}%` : ''}</Text>
                  </>
                ) : (
                  <Button title="Download" variant="secondary" onPress={() => {
                    startDownload(app.api, rec, (ok) => ok && app.update({ activeModel: rec.id }));
                  }} />
                )}
            </Card>
          ) : !app.modelsError ? (
            <Text style={[type.small, { color: c.textMuted, marginTop: space.lg }]}>No approved model fits this device’s memory yet.</Text>
          ) : null}
          <Text style={[type.caption, { color: c.textFaint, marginTop: space.md }]}>Downloads continue while you finish setup. You can manage models later in the Models tab.</Text>
        </>
      );
      primary = <Button title={inst ? 'Continue' : 'Continue without waiting'} variant={inst ? 'primary' : 'secondary'} onPress={() => { if (rec && !app.settings.activeModel) void app.update({ activeModel: rec.id }); next(); }} />;
      break;
    }
    default:
      body = (
        <>
          <Text style={[type.title, { color: c.text }]}>Stay in the loop</Text>
          <Text style={[type.body, { color: c.textMuted, marginTop: space.md }]}>
            Shared requests keep running on the network if you leave the app. We can notify you when an answer is ready. Your phone decides when background checks run, so a notification may arrive a few minutes late; opening the app always shows the latest result.
          </Text>
          {err ? <View style={{ marginTop: space.lg }}><ErrorBanner message={err} /></View> : null}
        </>
      );
      primary = (
        <View style={{ gap: space.sm }}>
          <Button title="Allow notifications" onPress={() => finish(true)} loading={busy} />
          <Button title="Not now" variant="ghost" onPress={() => finish(false)} disabled={busy} />
        </View>
      );
  }

  return (
    <View style={{ flex: 1, backgroundColor: c.bg, paddingTop: insets.top }}>
      <View style={{ flexDirection: 'row', gap: 4, paddingHorizontal: space.xl, paddingTop: space.lg }} accessibilityLabel={`Step ${step + 1} of ${STEPS}`}>
        {Array.from({ length: STEPS }, (_, i) => (
          <View key={i} style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: i <= step ? c.accent : c.elevated }} />
        ))}
      </View>
      <ScrollView contentContainerStyle={{ padding: space.xl, paddingTop: space.xxl, flexGrow: 1 }} keyboardShouldPersistTaps="handled">
        {body}
      </ScrollView>
      <View style={{ padding: space.xl, paddingBottom: insets.bottom + space.lg, gap: space.sm }}>
        {primary}
        {step > 0 ? <Button title="Back" variant="ghost" onPress={back} /> : null}
      </View>
    </View>
  );
}
