import { randomBytes } from 'crypto';
import { ed25519 } from '@noble/curves/ed25519';
import { newIdentity, parseProfile, profileEvent } from '../src/core/community';
import { formatPrice, listingEvent, listingProblem, parseListing } from '../src/core/market';
import {
  base58Decode, base58Encode, base64, formatSol, isAddress, lockWallet, lockedAddress, newWallet, parseSol, send, signTransfer,
  SolanaRpc, transferMessage, unlockWallet, walletFromSeed,
} from '../src/core/wallet';

const random = (n: number) => new Uint8Array(randomBytes(n));
const FAST = { N: 1 << 10, r: 8, p: 1 }; // test-only scrypt cost

describe('profile extras', () => {
  it('publishes interests, bot flag and wallet, and keeps them valid', () => {
    const id = newIdentity(random);
    const w = newWallet(random);
    const p = parseProfile(profileEvent(id, 'Ada', '', 1, undefined, { interests: ['Tech', 'tech', ' AI '], wallet: w.address }))!;
    expect(p.interests).toEqual(['tech', 'ai']);
    expect(p.wallet).toBe(w.address);
    expect(p.bot).toBeUndefined();
    expect(() => profileEvent(id, 'Ada', '', 1, undefined, { wallet: '0xabc' })).toThrow('Solana');
  });
});

describe('market', () => {
  const id = newIdentity(random);
  it('signs listings the relay accepts and reads them back', () => {
    const e = listingEvent(id, 'books', { title: ' First edition ', price: '25', currency: 'USD', area: 'Pune', images: ['ab'.repeat(32)] }, 100);
    expect(e.kind).toBe('listing');
    expect(e.channel).toBe('books');
    const item = parseListing(e)!;
    expect(item.listing.title).toBe('First edition');
    expect(formatPrice(item.listing)).toBe('25 USD');
    expect(formatPrice({ price: '1234567.5', currency: 'INR' })).toBe('1,234,567.5 INR');
    expect(formatPrice({ price: '0', currency: 'EUR' })).toBe('Free');
  });
  it('refuses what the relay refuses, and rejects tampering', () => {
    expect(listingProblem('weapons', { title: 'x', price: '1', currency: 'USD' })).toMatch('category');
    expect(listingProblem('books', { title: 'x', price: '-1', currency: 'USD' })).toMatch('price');
    expect(listingProblem('books', { title: 'x', price: '1.0000000001', currency: 'USD' })).toMatch('price');
    expect(listingProblem('books', { title: 'x', price: '1', currency: 'usd' })).toMatch('currency');
    expect(listingProblem('books', { title: 'x', price: '1', currency: 'SOL', pay: '0x12' })).toMatch('Solana');
    expect(() => listingEvent(id, 'books', { title: '  ', price: '1', currency: 'USD' }, 1)).toThrow('title');
    const e = listingEvent(id, 'art', { title: 'Print', price: '10', currency: 'EUR' }, 1);
    expect(parseListing({ ...e, content: e.content.replace('10', '1') })).toBeNull();
  });
});

describe('wallet', () => {
  it('encodes base58 like Solana (known vectors)', () => {
    expect(base58Encode(new Uint8Array(32))).toBe('11111111111111111111111111111111'); // the System Program
    expect(base58Encode(Uint8Array.from([0, 0, 1]))).toBe('112');
    expect(base58Encode(new TextEncoder().encode('Hello World!'))).toBe('2NEpo7TZRRrLZSi2U');
    expect([...base58Decode('2NEpo7TZRRrLZSi2U')]).toEqual([...new TextEncoder().encode('Hello World!')]);
    expect(isAddress('11111111111111111111111111111111')).toBe(true);
    expect(isAddress('0OIl')).toBe(false);
    expect(base64(Uint8Array.from([1, 2, 3, 4]))).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(base64(Uint8Array.from([255, 254]))).toBe(Buffer.from([255, 254]).toString('base64'));
  });

  it('converts amounts exactly', () => {
    expect(parseSol('1')).toBe(1_000_000_000n);
    expect(parseSol('0.000000001')).toBe(1n);
    expect(parseSol('12.5')).toBe(12_500_000_000n);
    expect(formatSol(12_500_000_000n)).toBe('12.5');
    expect(formatSol(1n)).toBe('0.000000001');
    expect(() => parseSol('0.0000000001')).toThrow();
    expect(() => parseSol('-1')).toThrow();
    expect(() => parseSol('1e3')).toThrow();
  });

  it('builds a System Program transfer and signs it with the wallet key', () => {
    const a = walletFromSeed('01'.repeat(32));
    const b = newWallet(random);
    const blockhash = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
    const msg = transferMessage(a.address, b.address, 1_500_000_000n, blockhash);
    // header, 3 keys, blockhash, 1 instruction
    expect([...msg.slice(0, 4)]).toEqual([1, 0, 1, 3]);
    expect(base58Encode(msg.slice(4, 36))).toBe(a.address);
    expect(base58Encode(msg.slice(36, 68))).toBe(b.address);
    expect([...msg.slice(68, 100)]).toEqual(new Array(32).fill(0));
    expect(base58Encode(msg.slice(100, 132))).toBe(blockhash);
    // program index 2, accounts [0,1], data = u32 2 (transfer) + u64 lamports
    expect([...msg.slice(132)]).toEqual([1, 2, 2, 0, 1, 12, 2, 0, 0, 0, 0x00, 0x2f, 0x68, 0x59, 0, 0, 0, 0]);
    const { wire, signature } = signTransfer(a, b.address, 1_500_000_000n, blockhash);
    expect(wire[0]).toBe(1);
    expect(ed25519.verify(wire.slice(1, 65), wire.slice(65), base58Decode(a.address))).toBe(true);
    expect(base58Decode(signature)).toEqual(wire.slice(1, 65));
    expect(() => transferMessage(a.address, a.address, 1n, blockhash)).toThrow('own address');
    expect(() => transferMessage(a.address, b.address, 0n, blockhash)).toThrow();
  });

  it('refuses unaffordable or mainnet sends before signing', async () => {
    const a = newWallet(random);
    const b = newWallet(random);
    const calls: string[] = [];
    const fake = async (_u: string, init: RequestInit) => {
      const m = JSON.parse(String(init.body)).method;
      calls.push(m);
      const result = m === 'getBalance' ? { value: 1_000_000 } : m === 'getLatestBlockhash' ? { value: { blockhash: base58Encode(random(32)) } } : 'sig';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    };
    await expect(send(new SolanaRpc('devnet', fake), a, b.address, '1')).rejects.toThrow('Not enough SOL');
    expect(calls).toEqual(['getBalance']);
    await expect(send(new SolanaRpc('mainnet-beta', fake), a, b.address, '0.0001')).rejects.toThrow('switched off');
    expect(await send(new SolanaRpc('devnet', fake), a, b.address, '0.0001')).toBe('sig');
    expect(calls.slice(-3)).toEqual(['getBalance', 'getLatestBlockhash', 'sendTransaction']);
  });

  it('keeps the key encrypted at rest', async () => {
    const w = newWallet(random);
    const locked = await lockWallet(w, 'correct horse battery', random, FAST);
    expect(locked).not.toContain(w.seed);
    expect(lockedAddress(locked)).toBe(w.address);
    expect(await unlockWallet(locked, 'correct horse battery')).toEqual(w);
    await expect(unlockWallet(locked, 'wrong horse battery!')).rejects.toThrow('Wrong passphrase');
    await expect(lockWallet(w, 'short', random)).rejects.toThrow('12');
  });
});
