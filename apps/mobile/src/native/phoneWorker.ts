// Device glue for the phone worker: identity in the keystore, real battery /
// network / foreground readings for the gate, and llama.rn as the runtime.
// Foreground only: the caller stops the worker when the app leaves the
// foreground, and the gate refuses work if it isn't active anyway.
import { AppState, Platform } from 'react-native';
import * as Battery from 'expo-battery';
import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import * as SecureStore from 'expo-secure-store';
import { MobileWorker, MobileHardware, WorkerIdentity, WorkerStats, registerMobileWorker } from '../core/mobileWorker';
import { ContributionLimits, evaluateGate } from '../core/contributionGate';
import { acceleratorTags } from '../core/acceleration';
import { snapshot } from './device';
import * as localLlm from './localLlm';
import { installed } from './modelStore';

const KEY = 'collective.phone-worker.identity.v1';
const random = (n: number) => Crypto.getRandomBytes(n);

export function hardware(): MobileHardware {
  return {
    os: Platform.OS, arch: Device.supportedCpuArchitectures?.[0] ?? 'unknown',
    cpu_model: Device.modelName ?? 'unknown', cpu_cores: 0,
    ram_total_mb: Device.totalMemory ? Math.round(Device.totalMemory / 1048576) : 0,
  };
}

export async function storedIdentity(baseUrl: string): Promise<WorkerIdentity | null> {
  const raw = await SecureStore.getItemAsync(KEY);
  if (!raw) return null;
  const id = JSON.parse(raw) as WorkerIdentity;
  return id.baseUrl === baseUrl ? id : null; // a different coordinator needs a new enrollment
}

export async function forgetIdentity(): Promise<void> {
  await SecureStore.deleteItemAsync(KEY);
}

/** Enrolls this phone with a token minted from the signed-in account. */
export async function enrollPhone(baseUrl: string, enrollmentToken: string, name: string): Promise<WorkerIdentity> {
  const id = await registerMobileWorker({ baseUrl, enrollmentToken, name, hardware: hardware(), random });
  await SecureStore.setItemAsync(KEY, JSON.stringify(id), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
  return id;
}

export async function startPhoneWorker(opts: {
  identity: WorkerIdentity;
  modelSlug: string;
  limits: () => ContributionLimits; // read on every check so changes apply at once
  onStats: (s: WorkerStats) => void;
}): Promise<MobileWorker> {
  const m = installed(opts.modelSlug);
  if (!m) throw new Error('Download and verify the model in the Models tab first.');
  await localLlm.load(m.slug, m.path);
  const gate = async () => {
    const [s, lowPower] = await Promise.all([snapshot(), Battery.isLowPowerModeEnabledAsync().catch(() => null)]);
    return evaluateGate({ appActive: AppState.currentState === 'active', charging: s.charging, network: s.network, batteryLevel: s.batteryLevel, lowPowerMode: lowPower }, opts.limits());
  };
  const w = new MobileWorker({
    identity: opts.identity, gate, random, hardware: hardware(), onStats: opts.onStats,
    runtime: {
      modelSlug: m.slug, modelSha256: m.sha256,
      accelerators: () => acceleratorTags(Platform.OS, localLlm.acceleration()),
      generate: (messages, params, onText, signal) =>
        localLlm.generateForWorker(m.slug, messages as Parameters<typeof localLlm.generateForWorker>[1], params, onText, signal),
    },
  });
  w.start();
  return w;
}
