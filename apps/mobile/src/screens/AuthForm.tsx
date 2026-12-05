// Sign in / create account. An account is only needed for shared inference,
// credits and contribution; local chat works without one.
import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { ApiError } from '../core/api';
import { useApp } from '../state/AppState';
import { Button, ErrorBanner, Field, Segmented } from '../ui/components';
import { space, type, useTheme } from '../ui/theme';

export function AuthForm({ onDone }: { onDone: () => void }) {
  const c = useTheme();
  const { api, setUser, refresh } = useApp();
  const [mode, setMode] = useState<'signin' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});

  const submit = async () => {
    const fe: Record<string, string> = {};
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) fe.email = 'Enter a valid email address.';
    if (password.length < (mode === 'signup' ? 10 : 1)) fe.password = mode === 'signup' ? 'Use at least 10 characters.' : 'Enter your password.';
    setFieldErr(fe);
    if (Object.keys(fe).length) return;
    setBusy(true);
    setErr(null);
    try {
      const t = mode === 'signup'
        ? await api.register(email.trim(), password, name.trim() || email.split('@')[0])
        : await api.login(email.trim(), password);
      setUser(t.user);
      await refresh();
      onDone();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View>
      <Segmented options={[{ value: 'signup', label: 'Create account' }, { value: 'signin', label: 'Sign in' }]} value={mode} onChange={setMode} />
      <View style={{ height: space.lg }} />
      {err ? <View style={{ marginBottom: space.md }}><ErrorBanner message={err} /></View> : null}
      {mode === 'signup' ? <Field label="Name" value={name} onChangeText={setName} autoComplete="name" placeholder="Optional" /> : null}
      <Field label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" textContentType="emailAddress" error={fieldErr.email} />
      <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} textContentType={mode === 'signup' ? 'newPassword' : 'password'} error={fieldErr.password} onSubmitEditing={submit} />
      <Button title={mode === 'signup' ? 'Create account' : 'Sign in'} onPress={submit} loading={busy} />
      <Text style={[type.caption, { color: c.textFaint, marginTop: space.md }]}>
        Your password is sent over the connection to the coordinator and stored only as an Argon2id hash. Session tokens are kept in this device’s secure keystore.
      </Text>
    </View>
  );
}
