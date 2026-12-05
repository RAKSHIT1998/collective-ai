// Decides whether this phone may serve other people's requests right now.
// Pure so it is unit-tested; the device layer feeds it real readings.
// Unknown readings count as "no": we never assume a phone is charging.
import type { GateResult } from './mobileWorker';

export interface ContributionLimits {
  requireCharging: boolean;
  requireWifi: boolean;
  minBatteryPct: number; // 0..100
}
export const defaultLimits: ContributionLimits = { requireCharging: true, requireWifi: true, minBatteryPct: 50 };

export interface GateReading {
  appActive: boolean;
  charging: boolean | null;
  network: 'wifi' | 'cellular' | 'none' | 'other' | null;
  batteryLevel: number | null; // 0..1
  lowPowerMode: boolean | null;
}

export function evaluateGate(r: GateReading, l: ContributionLimits): GateResult {
  if (!r.appActive) return { ok: false, reason: 'App is not in the foreground' };
  if (r.lowPowerMode) return { ok: false, reason: 'Low Power Mode is on' };
  if (l.requireCharging && r.charging !== true) return { ok: false, reason: r.charging === null ? 'Charging state unknown' : 'Not charging' };
  if (l.requireWifi && r.network !== 'wifi') return { ok: false, reason: r.network === null ? 'Network type unknown' : 'Not on Wi-Fi' };
  if (r.network === 'none') return { ok: false, reason: 'Offline' };
  if (r.batteryLevel === null) return { ok: false, reason: 'Battery level unknown' };
  if (r.batteryLevel * 100 < l.minBatteryPct) return { ok: false, reason: `Battery below ${l.minBatteryPct}%` };
  return { ok: true };
}
