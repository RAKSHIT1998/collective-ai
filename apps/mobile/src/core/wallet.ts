// A non-custodial Solana wallet. The private key is created on the device,
// encrypted there with a passphrase (scrypt + XChaCha20-Poly1305) and never
// sent anywhere: relays and coordinators never see it. Transactions are
// built and signed on the device and sent straight to a Solana RPC node.
//
// Safety rules in this module:
// - Main network transfers are switched off (MAINNET_ENABLED) until the
//   wallet has had an independent security review. Devnet and testnet
//   carry tokens with no value.
// - Amounts are exact integers (lamports, bigint); no floating point.
// - The wallet key is separate from the community identity key, so a
//   leaked backup of one doesn't expose the other.
// - Sending to yourself, to malformed addresses or more than the balance
//   (less the fee) is refused before anything is signed.
import { ed25519 } from '@noble/curves/ed25519';
import { scryptAsync } from '@noble/hashes/scrypt';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import type { RandomBytes } from './community';
import { b64urlEncode } from './mobileWorker';
import { b64urlDecode } from './verify';

export type SolanaCluster = 'devnet' | 'testnet' | 'mainnet-beta';
export const MAINNET_ENABLED = false;
export const CLUSTERS: Record<SolanaCluster, { rpc: string; label: string; real: boolean }> = {
  devnet: { rpc: 'https://api.devnet.solana.com', label: 'Devnet (test tokens, no value)', real: false },
  testnet: { rpc: 'https://api.testnet.solana.com', label: 'Testnet (test tokens, no value)', real: false },
  'mainnet-beta': { rpc: 'https://api.mainnet-beta.solana.com', label: 'Mainnet (real money)', real: true },
};
export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** The fee for one signature (Solana's base fee). */
export const BASE_FEE_LAMPORTS = 5000n;
const SYSTEM_PROGRAM = new Uint8Array(32);

// ---------------------------------------------------------------- base58

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error('Not base58.');
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** A Solana address: base58 of a 32-byte public key. */
export function isAddress(s: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    return base58Decode(s).length === 32;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- keys

export interface Wallet {
  /** 32-byte Ed25519 seed, hex. Secret. */
  seed: string;
  address: string;
}

export function newWallet(random: RandomBytes): Wallet {
  const seed = random(32);
  return { seed: bytesToHex(seed), address: base58Encode(ed25519.getPublicKey(seed)) };
}

export function walletFromSeed(seedHex: string): Wallet {
  const seed = hexToBytes(seedHex);
  if (seed.length !== 32) throw new Error('Bad wallet key.');
  return { seed: seedHex, address: base58Encode(ed25519.getPublicKey(seed)) };
}

function hexToBytes(h: string): Uint8Array {
  if (!/^([0-9a-f]{2})*$/.test(h)) throw new Error('Bad hex.');
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

// ---------------------------------------------------------------- amounts

/** "1.5" SOL -> 1500000000n lamports, exactly. */
export function parseSol(input: string): bigint {
  const s = input.trim();
  if (!/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,9})?$/.test(s)) throw new Error('Write the amount as a number of SOL, like 0.5.');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * LAMPORTS_PER_SOL + BigInt(frac.padEnd(9, '0'));
}

export function formatSol(lamports: bigint): string {
  const neg = lamports < 0n;
  const v = neg ? -lamports : lamports;
  const whole = v / LAMPORTS_PER_SOL;
  const frac = (v % LAMPORTS_PER_SOL).toString().padStart(9, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

// ---------------------------------------------------------------- transactions

function shortVec(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    let b = n & 0x7f;
    n >>= 7;
    if (n === 0) {
      out.push(b);
      return out;
    }
    b |= 0x80;
    out.push(b);
  }
}

function u64le(v: bigint): number[] {
  const out: number[] = [];
  for (let i = 0; i < 8; i++) out.push(Number((v >> BigInt(8 * i)) & 0xffn));
  return out;
}

/** The message of a legacy transaction with one System Program transfer. */
export function transferMessage(from: string, to: string, lamports: bigint, recentBlockhash: string): Uint8Array {
  if (!isAddress(from) || !isAddress(to)) throw new Error('That is not a Solana address.');
  if (from === to) throw new Error('You can’t send to your own address.');
  if (lamports <= 0n || lamports >= 1n << 64n) throw new Error('The amount must be more than zero.');
  const blockhash = base58Decode(recentBlockhash);
  if (blockhash.length !== 32) throw new Error('Bad blockhash from the network.');
  const data = [2, 0, 0, 0, ...u64le(lamports)]; // SystemInstruction::Transfer
  return Uint8Array.from([
    1, 0, 1, // header: 1 signature; 0 read-only signed; 1 read-only unsigned (the program)
    ...shortVec(3), ...base58Decode(from), ...base58Decode(to), ...SYSTEM_PROGRAM,
    ...blockhash,
    ...shortVec(1), 2, ...shortVec(2), 0, 1, ...shortVec(data.length), ...data,
  ]);
}

/** A signed transfer, ready for sendTransaction (base64 wire format). */
export function signTransfer(w: Wallet, to: string, lamports: bigint, recentBlockhash: string): { wire: Uint8Array; signature: string } {
  const msg = transferMessage(w.address, to, lamports, recentBlockhash);
  const sig = ed25519.sign(msg, hexToBytes(w.seed));
  return { wire: Uint8Array.from([...shortVec(1), ...sig, ...msg]), signature: base58Encode(sig) };
}

// ---------------------------------------------------------------- RPC

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export class SolanaRpc {
  constructor(public cluster: SolanaCluster = 'devnet', private fetchImpl: FetchFn = (u, i) => fetch(u, i), private url = CLUSTERS[cluster].rpc) {}

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`Solana RPC answered ${res.status}.`);
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result as T;
  }

  async balance(address: string): Promise<bigint> {
    const r = await this.call<{ value: number }>('getBalance', [address, { commitment: 'confirmed' }]);
    return BigInt(r.value);
  }

  async latestBlockhash(): Promise<string> {
    const r = await this.call<{ value: { blockhash: string } }>('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    return r.value.blockhash;
  }

  async sendRaw(wire: Uint8Array): Promise<string> {
    return this.call<string>('sendTransaction', [base64(wire), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  }

  async status(signature: string): Promise<'processed' | 'confirmed' | 'finalized' | 'failed' | null> {
    const r = await this.call<{ value: ({ confirmationStatus: string; err: unknown } | null)[] }>('getSignatureStatuses', [[signature]]);
    const s = r.value[0];
    if (!s) return null;
    if (s.err) return 'failed';
    return s.confirmationStatus as 'processed' | 'confirmed' | 'finalized';
  }

  /** Free test tokens; only devnet and testnet give them. */
  async airdrop(address: string, lamports: bigint): Promise<string> {
    if (CLUSTERS[this.cluster].real) throw new Error('Airdrops only exist on test networks.');
    return this.call<string>('requestAirdrop', [address, Number(lamports)]);
  }

  async history(address: string, limit = 20): Promise<{ signature: string; blockTime: number | null; err: unknown }[]> {
    return this.call('getSignaturesForAddress', [address, { limit }]);
  }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Standard base64 (with padding), as Solana RPC expects. */
export function base64(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=');
  }
  return out;
}

/** Checks, signs and sends a transfer. Returns the transaction signature. */
export async function send(rpc: SolanaRpc, w: Wallet, to: string, amountSol: string): Promise<string> {
  if (CLUSTERS[rpc.cluster].real && !MAINNET_ENABLED) throw new Error('Real-money transfers are switched off until the wallet has been independently reviewed.');
  const lamports = parseSol(amountSol);
  if (!isAddress(to)) throw new Error('That is not a Solana address.');
  if (to === w.address) throw new Error('You can’t send to your own address.');
  const bal = await rpc.balance(w.address);
  if (lamports + BASE_FEE_LAMPORTS > bal) throw new Error(`Not enough SOL: you have ${formatSol(bal)} and need ${formatSol(lamports + BASE_FEE_LAMPORTS)} including the fee.`);
  const { wire } = signTransfer(w, to, lamports, await rpc.latestBlockhash());
  return rpc.sendRaw(wire);
}

export const explorerUrl = (sig: string, cluster: SolanaCluster) =>
  `https://explorer.solana.com/tx/${sig}${cluster === 'mainnet-beta' ? '' : `?cluster=${cluster}`}`;

// ---------------------------------------------------------------- storage

export const MIN_WALLET_PASSPHRASE = 12;
const WALLET_AAD = utf8ToBytes('collective-wallet-v1');
// 2^16 × 8 × 128 bytes = 64 MiB per guess: slows offline guessing of a
// stolen wallet file. Stored with the file so it can be raised later.
const WALLET_SCRYPT = { N: 1 << 16, r: 8, p: 1 };

/** Encrypts the wallet with a passphrase, for storing on the device. */
export async function lockWallet(w: Wallet, passphrase: string, random: RandomBytes, cost = WALLET_SCRYPT): Promise<string> {
  if (passphrase.length < MIN_WALLET_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_WALLET_PASSPHRASE} characters.`);
  const salt = random(16);
  const nonce = random(24);
  const key = await scryptAsync(utf8ToBytes(passphrase.normalize('NFKC')), salt, { ...cost, dkLen: 32 });
  const ct = xchacha20poly1305(key, nonce, WALLET_AAD).encrypt(utf8ToBytes(w.seed));
  key.fill(0);
  return JSON.stringify({ v: 1, kdf: 'scrypt', ...cost, address: w.address, salt: b64urlEncode(salt), nonce: b64urlEncode(nonce), ciphertext: b64urlEncode(ct) });
}

export function lockedAddress(locked: string): string {
  return (JSON.parse(locked) as { address: string }).address;
}

export async function unlockWallet(locked: string, passphrase: string): Promise<Wallet> {
  const b = JSON.parse(locked) as { v: number; kdf: string; N: number; r: number; p: number; address: string; salt: string; nonce: string; ciphertext: string };
  if (b.v !== 1 || b.kdf !== 'scrypt' || b.N > 1 << 20 || b.r > 32 || b.p > 4) throw new Error('This wallet file is from a newer app version.');
  const key = await scryptAsync(utf8ToBytes(passphrase.normalize('NFKC')), b64urlDecode(b.salt), { N: b.N, r: b.r, p: b.p, dkLen: 32 });
  let seed: string;
  try {
    seed = new TextDecoder().decode(xchacha20poly1305(key, b64urlDecode(b.nonce), WALLET_AAD).decrypt(b64urlDecode(b.ciphertext)));
  } catch {
    throw new Error('Wrong passphrase.');
  } finally {
    key.fill(0);
  }
  const w = walletFromSeed(seed);
  if (w.address !== b.address) throw new Error('This wallet file is damaged.');
  return w;
}
