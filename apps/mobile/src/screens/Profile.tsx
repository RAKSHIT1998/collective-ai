// Profile: account, credits (from the real ledger), plan, app settings,
// sign out and account deletion. Paid plans and ads are not offered because
// payments are not implemented; the UI says so instead of faking a checkout.
import React, { useEffect, useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError, LedgerEntry } from '../core/api';
import { useApp } from '../state/AppState';
import { AuthForm } from './AuthForm';
import { Badge, Button, Card, ErrorBanner, Field, SectionTitle, Segmented, ToggleRow } from '../ui/components';
import { space, type, useTheme } from '../ui/theme';
import { requestNotificationPermission, enableBackgroundChecks } from '../native/background';

const KIND_LABEL: Record<string, string> = {
  grant: 'Welcome credits', charge: 'Shared request', earn: 'Earned by your worker', refund: 'Refund', reversal: 'Reversal', adjustment: 'Adjustment', platform_fee: 'Platform fee',
};

export function Profile() {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  const [ledger, setLedger] = useState<LedgerEntry[] | null>(null);
  const [usage, setUsage] = useState<Record<string, number> | null>(null);
  const [url, setUrl] = useState(app.settings.coordinatorUrl ?? '');
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!app.user) return;
    app.api.ledger().then((l) => setLedger(l.data.slice(0, 15))).catch(() => setLedger(null));
    app.api.usage().then(setUsage).catch(() => setUsage(null));
  }, [app.api, app.user, app.balance]);

  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }} contentContainerStyle={{ padding: space.lg, paddingTop: insets.top + space.lg, paddingBottom: space.xxl }} keyboardShouldPersistTaps="handled">
      <Text style={[type.title, { color: c.text }]}>Profile</Text>
      {err ? <View style={{ marginTop: space.md }}><ErrorBanner message={err} /></View> : null}

      <SectionTitle>Account</SectionTitle>
      {app.user ? (
        <Card>
          <Text style={[type.heading, { color: c.text }]}>{app.user.display_name}</Text>
          <Text style={[type.small, { color: c.textMuted }]}>{app.user.email}</Text>
          <View style={{ flexDirection: 'row', gap: 6, marginTop: space.sm }}>
            <Badge label={`${app.user.plan.toUpperCase()} PLAN`} tone="accent" />
            {app.user.role === 'admin' ? <Badge label="ADMIN" tone="violet" /> : null}
          </View>
        </Card>
      ) : (
        <Card><AuthForm onDone={() => app.toast('Signed in')} /></Card>
      )}

      {app.user ? (
        <>
          <SectionTitle>Credits</SectionTitle>
          <Card>
            <View style={{ flexDirection: 'row' }}>
              {[
                ['Available', app.balance?.available],
                ['Reserved', app.balance?.reserved],
                ['Spent', usage?.credits_spent],
              ].map(([k, v]) => (
                <View key={k as string} style={{ flex: 1 }}>
                  <Text style={[type.caption, { color: c.textFaint }]}>{k}</Text>
                  <Text style={[type.heading, { color: c.text }]}>{typeof v === 'number' ? v.toLocaleString() : '—'}</Text>
                </View>
              ))}
            </View>
            <Text style={[type.caption, { color: c.textFaint, marginTop: space.sm }]}>
              Shared requests reserve credits up front and charge only for tokens actually generated. Requests served by your own worker are free.
            </Text>
            {ledger?.length ? (
              <View style={{ marginTop: space.md }}>
                {ledger.map((e) => (
                  <View key={e.id} style={{ flexDirection: 'row', paddingVertical: 6 }}>
                    <View style={{ flex: 1 }}>
                      <Text style={[type.small, { color: c.text }]}>{KIND_LABEL[e.kind] ?? e.kind}</Text>
                      <Text style={[type.caption, { color: c.textFaint }]}>{new Date(e.created_at).toLocaleString()}</Text>
                    </View>
                    <Text style={[type.small, { color: e.amount >= 0 ? c.success : c.text }]}>{e.amount >= 0 ? '+' : ''}{e.amount.toLocaleString()}</Text>
                  </View>
                ))}
              </View>
            ) : null}
          </Card>

          <SectionTitle>Plan</SectionTitle>
          <Card>
            <Text style={[type.small, { color: c.textMuted }]}>
              Paid plans and credit top-ups aren’t available yet: payment processing isn’t connected, so nothing here can charge you. On-device chat is free and unlimited.
            </Text>
            <Text style={[type.caption, { color: c.textFaint, marginTop: space.sm }]}>Ads are not shown in this app, and will never appear inside AI answers.</Text>
          </Card>
        </>
      ) : null}

      <SectionTitle>App</SectionTitle>
      <Card>
        <Text style={[type.caption, { color: c.textMuted, marginBottom: space.sm }]}>Appearance</Text>
        <Segmented options={[{ value: 'system', label: 'System' }, { value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]}
          value={app.settings.theme} onChange={(v) => app.update({ theme: v })} />
        <ToggleRow title="Notify when a shared answer is ready" detail="Checked by the OS in the background; may be delayed." value={app.settings.notifyOnComplete}
          onChange={async (v) => {
            if (v && !(await requestNotificationPermission())) return setErr('Notifications are blocked in system settings.');
            if (v) await enableBackgroundChecks().catch(() => undefined);
            await app.update({ notifyOnComplete: v });
          }} />
        <View style={{ height: space.sm }} />
        <Field label="Coordinator URL" value={url} onChangeText={setUrl} autoCapitalize="none" autoCorrect={false} keyboardType="url" placeholder={app.api.baseUrl} />
        <Button title="Save URL" variant="secondary" onPress={async () => {
          const v = url.trim();
          if (v && !/^https?:\/\/[^\s]+$/.test(v)) return setErr('Enter a full URL, for example https://coordinator.example.com');
          if (v.startsWith('http://') && !/\/\/(localhost|127\.|10\.|192\.168\.)/.test(v)) return setErr('Use https:// for remote coordinators.');
          setErr(null);
          await app.update({ coordinatorUrl: v || null });
          app.toast('Saved');
        }} />
      </Card>

      {app.user ? (
        <>
          <SectionTitle>Session</SectionTitle>
          <Button title="Sign out" variant="secondary" onPress={app.signOut} />
          <View style={{ height: space.sm }} />
          <Button title="Delete account" variant="danger" onPress={() => Alert.alert(
            'Delete your account?',
            'Your sign-in details are anonymised, the text of your shared requests and server-side conversations is deleted, and your devices, workers and API keys are revoked. Credit and usage records are kept without content for accounting. Chats stored only on this phone stay until you delete them in Privacy.',
            [{ text: 'Cancel', style: 'cancel' }, { text: 'Delete', style: 'destructive', onPress: async () => {
              try {
                await app.api.deleteAccount();
                await app.signOut();
              } catch (e) {
                setErr(e instanceof ApiError ? e.message : 'Could not delete the account.');
              }
            } }],
          )} />
        </>
      ) : null}
      <Text style={[type.caption, { color: c.textFaint, marginTop: space.xl, textAlign: 'center' }]}>Collective AI · coordinator {app.api.baseUrl}</Text>
    </ScrollView>
  );
}
