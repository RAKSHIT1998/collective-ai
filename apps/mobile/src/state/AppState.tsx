// App-wide state: API client, settings, session, network status, models and
// the shared-inference consent. Everything shown in the UI comes from here or
// directly from the coordinator — no placeholder numbers.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState as RNAppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiClient, ApiError, Balance, Model, NetworkStatus, User } from '../core/api';
import { pinnedNetworkKey, refreshCoordinators } from '../core/coordinators';
import { defaultSettings, loadSettings, saveSettings, secureTokenStore, Settings, enforceRetention } from '../native/storage';
import { configureBackground } from '../native/background';
import { snapshot, DeviceSnapshot } from '../native/device';

const MODELS_CACHE = 'collective.models.cache.v1'; // lets installed models work offline after a cold start

export const DEFAULT_COORDINATOR = process.env.EXPO_PUBLIC_COORDINATOR_URL ?? 'http://localhost:8080';

export interface AppCtx {
  ready: boolean;
  api: ApiClient;
  settings: Settings;
  update: (patch: Partial<Settings>) => Promise<void>;
  user: User | null;
  setUser: (u: User | null) => void;
  signOut: () => Promise<void>;
  balance: Balance | null;
  network: NetworkStatus | null;
  networkError: string | null;
  models: Model[];
  modelsError: string | null;
  sharedConsent: boolean;
  policyVersion: string | null;
  setSharedConsent: (granted: boolean) => Promise<void>;
  device: DeviceSnapshot | null;
  refresh: () => Promise<void>;
  toast: (msg: string) => void;
  toastMessage: string | null;
}

const Ctx = createContext<AppCtx | null>(null);
export const useApp = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useApp outside provider');
  return c;
};

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [user, setUser] = useState<User | null>(null);
  const [balance, setBalance] = useState<Balance | null>(null);
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [sharedConsent, setConsentState] = useState(false);
  const [policyVersion, setPolicyVersion] = useState<string | null>(null);
  const [device, setDevice] = useState<DeviceSnapshot | null>(null);
  const [toastMessage, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const baseUrl = settings.coordinatorUrl || DEFAULT_COORDINATOR;
  const api = useMemo(
    () => new ApiClient({ baseUrl, tokens: secureTokenStore, onSignedOut: () => setUser(null) }),
    [baseUrl],
  );

  const toast = useCallback((m: string) => {
    setToast(m);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2400);
  }, []);

  const update = useCallback(async (patch: Partial<Settings>) => {
    setSettings((cur) => {
      const next = { ...cur, ...patch };
      void saveSettings(next);
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    setDevice(await snapshot().catch(() => null));
    const tasks: Promise<unknown>[] = [
      pinnedNetworkKey(api, {
        get: () => AsyncStorage.getItem(`collective.network-key.v1:${api.primaryUrl}`),
        set: (k) => AsyncStorage.setItem(`collective.network-key.v1:${api.primaryUrl}`, k),
      }).then((k) => refreshCoordinators(api, k)).catch(() => undefined),
      api.networkStatus().then((n) => { setNetwork(n); setNetworkError(null); })
        .catch((e) => { setNetwork(null); setNetworkError(e instanceof ApiError ? e.message : 'Network status unavailable'); }),
      api.models().then((m) => { setModels(m); setModelsError(null); void AsyncStorage.setItem(MODELS_CACHE, JSON.stringify(m)); })
        .catch((e) => setModelsError(e instanceof ApiError ? e.message : 'Could not load models')),
    ];
    if (await api.accessToken()) {
      tasks.push(
        api.me().then(setUser).catch((e) => { if (e instanceof ApiError && e.status === 401) setUser(null); }),
        api.balance().then(setBalance).catch(() => setBalance(null)),
        api.consents().then((c) => {
          setPolicyVersion(c.current_policy_version);
          const shared = c.data.find((x) => x.consent_type === 'shared_inference');
          // Consent to an older policy version does not count.
          setConsentState(!!shared?.granted && shared.policy_version === c.current_policy_version);
        }).catch(() => undefined),
      );
    }
    await Promise.all(tasks);
  }, [api]);

  useEffect(() => {
    (async () => {
      const s = await loadSettings();
      setSettings(s);
      const cached = await AsyncStorage.getItem(MODELS_CACHE).catch(() => null);
      if (cached) setModels(JSON.parse(cached));
      await enforceRetention(s.retentionDays).catch(() => 0);
      const t = await secureTokenStore.load().catch(() => null);
      if (t) setUser(t.user);
      setReady(true);
    })();
  }, []);

  useEffect(() => {
    if (!ready) return;
    configureBackground(baseUrl);
    void refresh();
    const sub = RNAppState.addEventListener('change', (st) => st === 'active' && void refresh());
    const iv = setInterval(() => void refresh(), 30000);
    return () => { sub.remove(); clearInterval(iv); };
  }, [ready, baseUrl, refresh]);

  const setSharedConsent = useCallback(async (granted: boolean) => {
    let pv = policyVersion;
    if (!pv) pv = (await api.consents()).current_policy_version;
    await api.recordConsent('shared_inference', granted, pv);
    setPolicyVersion(pv);
    setConsentState(granted);
    if (!granted && settings.routing !== 'local_only') await update({ routing: 'local_only' });
  }, [api, policyVersion, settings.routing, update]);

  const signOut = useCallback(async () => {
    await api.logout().catch(() => undefined);
    setUser(null);
    setBalance(null);
    setConsentState(false);
    await update({ routing: 'local_only' });
  }, [api, update]);

  const value: AppCtx = {
    ready, api, settings, update, user, setUser, signOut, balance, network, networkError, models, modelsError,
    sharedConsent, policyVersion, setSharedConsent, device, refresh, toast, toastMessage,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
