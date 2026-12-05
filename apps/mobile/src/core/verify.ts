// Model integrity: signed-manifest verification and streaming SHA-256.
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { SignedManifestWire } from './api';

export interface ModelManifest {
  slug: string;
  name: string;
  publisher: string;
  license: string;
  format: string;
  quantization: string;
  size_bytes: number;
  sha256: string;
  download_url: string;
  source_repo: string;
  source_revision: string;
  context_length: number;
  required_ram_mb: number;
  platforms: string[];
}

export function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64); // available in Hermes (RN ≥0.74) and Node ≥16
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Verifies the coordinator's signature and returns the *signed* manifest. */
export function verifyManifest(pinnedPublicKeyB64: string, sm: SignedManifestWire): ModelManifest {
  const payload = b64urlDecode(sm.payload);
  const sig = b64urlDecode(sm.signature);
  const pub = b64urlDecode(pinnedPublicKeyB64);
  const prefix = enc.encode('collective-manifest-v1\n');
  const msg = new Uint8Array(prefix.length + payload.length);
  msg.set(prefix);
  msg.set(payload, prefix.length);
  if (sig.length !== 64 || pub.length !== 32 || !ed25519.verify(sig, msg, pub)) {
    throw new Error('Model manifest signature is invalid. The download was blocked.');
  }
  const m = JSON.parse(dec.decode(payload)) as ModelManifest;
  if (!/^[0-9a-f]{64}$/.test(m.sha256) || m.format !== 'gguf') throw new Error('Model manifest is malformed.');
  return m;
}

/** Incremental SHA-256 so multi-gigabyte files are never held in memory. */
export class StreamingSHA256 {
  private h = sha256.create();
  private n = 0;
  update(chunk: Uint8Array): void {
    this.h.update(chunk);
    this.n += chunk.length;
  }
  get bytes(): number {
    return this.n;
  }
  hex(): string {
    return bytesToHex(this.h.digest());
  }
}

export async function hashStream(stream: ReadableStream<Uint8Array>, onProgress?: (bytes: number) => void): Promise<string> {
  const h = new StreamingSHA256();
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    h.update(value);
    onProgress?.(h.bytes);
  }
  return h.hex();
}

export interface CoordinatorRecord {
  peer_id: string;
  url: string;
  region?: string;
  key_id: string;
  issued_at: string;
  expires_at: string;
}
export interface SignedCoordinatorRecord { record: CoordinatorRecord; payload: string; signature: string }

/**
 * Verifies a coordinator record from the p2p directory (network/p2p) and
 * returns the *signed* record. Rejects bad signatures, expired records and
 * plain-http URLs other than local development addresses.
 */
export function verifyCoordinatorRecord(pinnedPublicKeyB64: string, sr: SignedCoordinatorRecord, nowMs = Date.now()): CoordinatorRecord {
  const payload = b64urlDecode(sr.payload);
  const sig = b64urlDecode(sr.signature);
  const pub = b64urlDecode(pinnedPublicKeyB64);
  const prefix = enc.encode('collective-coordinator-record-v1\n');
  const msg = new Uint8Array(prefix.length + payload.length);
  msg.set(prefix);
  msg.set(payload, prefix.length);
  if (sig.length !== 64 || pub.length !== 32 || !ed25519.verify(sig, msg, pub)) throw new Error('coordinator record signature invalid');
  const r = JSON.parse(dec.decode(payload)) as CoordinatorRecord;
  if (!(nowMs < Date.parse(r.expires_at))) throw new Error('coordinator record expired');
  if (!/^https:\/\//.test(r.url) && !/^http:\/\/(localhost|127\.|10\.|192\.168\.)/.test(r.url)) throw new Error('coordinator record URL is not https');
  return r;
}
