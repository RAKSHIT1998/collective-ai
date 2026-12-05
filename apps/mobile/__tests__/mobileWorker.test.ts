// Cross-checks the phone worker's crypto against vectors produced by the Go
// protocol package (network/protocol), so both sides stay byte-identical.
import { ed25519 } from '@noble/curves/ed25519';
import { b64urlDecode } from '../src/core/verify';
import { b64urlEncode, requestSigningString, verifyLease, SignedLease } from '../src/core/mobileWorker';

const seed = Uint8Array.from({ length: 32 }, (_, i) => i);
const PUB = 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg';
const lease: SignedLease = {
  lease: {} as SignedLease['lease'],
  payload: 'eyJqb2JfaWQiOiJqMSIsIndvcmtlcl9pZCI6IncxIiwiZmVuY2luZ190b2tlbiI6MywibW9kZWxfc2x1ZyI6Im0iLCJtb2RlbF9zaGEyNTYiOiJhYiIsImlzc3VlZF9hdCI6IjIwMjMtMTEtMTRUMjI6MTM6MjBaIiwiZXhwaXJlc19hdCI6IjIwOTYtMTAtMDJUMDc6MDY6NDBaIn0',
  signature: 'Kd6oKaaC6Q5Kz0_8ZNj1TQVEYlh9iHhbJZA8e2RmnmEedlZ7gkIXtASeD6Qm0XPZ_sncuFTgIHpWBOiSEXXFBw',
};

const tamper = (p: string) => b64urlEncode(new TextEncoder().encode(new TextDecoder().decode(b64urlDecode(p)).replace('"j1"', '"j2"')));

describe('mobile worker protocol', () => {
  it('derives the same public key as Go', () => {
    expect(b64urlEncode(ed25519.getPublicKey(seed))).toBe(PUB);
  });
  it('signs requests byte-identically to protocol.SignRequest', () => {
    const msg = requestSigningString('POST', '/v1/worker/heartbeat', 1700000000, 'bm9uY2U', new TextEncoder().encode('{"a":1}'));
    expect(b64urlEncode(ed25519.sign(msg, seed))).toBe('GpB8ljccN8Ttny7WFD_GJSeD--NLqWhe4gjo9aGhqDW-5J7rNEfSoYjQDxuGuNNm-2_kWugHk6Itq-pfOAWTAg');
  });
  it('verifies a Go-signed lease and returns the signed fields', () => {
    const l = verifyLease(PUB, lease, 'w1', Date.parse('2026-01-01T00:00:00Z'));
    expect(l).toMatchObject({ job_id: 'j1', worker_id: 'w1', fencing_token: 3, model_slug: 'm' });
  });
  it('refuses leases for another worker, expired, tampered or under another key', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(() => verifyLease(PUB, lease, 'w2', now)).toThrow(/another worker/);
    expect(() => verifyLease(PUB, lease, 'w1', Date.parse('2097-01-01T00:00:00Z'))).toThrow(/expired/);
    expect(() => verifyLease(PUB, { ...lease, payload: tamper(lease.payload) }, 'w1', now)).toThrow(/signature/);
    const other = b64urlEncode(ed25519.getPublicKey(new Uint8Array(32).fill(9)));
    expect(() => verifyLease(other, lease, 'w1', now)).toThrow(/signature/);
  });
});

import { evaluateGate, defaultLimits, GateReading } from '../src/core/contributionGate';
describe('contribution gate', () => {
  const good: GateReading = { appActive: true, charging: true, network: 'wifi', batteryLevel: 0.8, lowPowerMode: false };
  it('allows a charging phone on Wi-Fi above the battery floor', () => expect(evaluateGate(good, defaultLimits).ok).toBe(true));
  it.each([
    [{ appActive: false }, /foreground/],
    [{ charging: false }, /Not charging/],
    [{ charging: null }, /unknown/],
    [{ network: 'cellular' as const }, /Wi-Fi/],
    [{ batteryLevel: 0.3 }, /below 50%/],
    [{ batteryLevel: null }, /unknown/],
    [{ lowPowerMode: true }, /Low Power/],
  ])('refuses %o', (patch, re) => {
    const r = evaluateGate({ ...good, ...patch }, defaultLimits);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(re);
  });
  it('honours relaxed limits but never runs offline', () => {
    const relaxed = { requireCharging: false, requireWifi: false, minBatteryPct: 20 };
    expect(evaluateGate({ ...good, charging: false, network: 'cellular', batteryLevel: 0.3 }, relaxed).ok).toBe(true);
    expect(evaluateGate({ ...good, network: 'none' }, relaxed).ok).toBe(false);
  });
});
