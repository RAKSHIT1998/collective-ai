import { randomBytes } from 'crypto';
import {
  AccountRelays, accountOf, changePassword, claimAccount, handleProblem, logIn, newRecovery, newRecoveryCode, normaliseHandle,
  normaliseRecoveryCode, openWithPassword, parseAccount, passwordProblem, recoverAccount,
} from '../src/core/account';
import { CommunityEvent, newIdentity, verifyEvent } from '../src/core/community';

const random = (n: number) => new Uint8Array(randomBytes(n));

/** An in-memory relay with the same account rules as the Go relay. */
class FakeRelay implements AccountRelays {
  live = new Map<string, CommunityEvent>(); // handle -> live account event
  all: CommunityEvent[] = [];
  async events(path: string) {
    const byKey = path.match(/\?pubkey=(.+)$/);
    if (byKey) return [...this.live.values()].filter((e) => e.pubkey === decodeURIComponent(byKey[1]));
    const e = this.live.get(decodeURIComponent(path.split('/').pop()!));
    return e ? [e] : [];
  }
  async publish(ev: CommunityEvent) {
    if (!verifyEvent(ev)) throw new Error('bad signature');
    const holder = this.live.get(ev.channel!);
    if (holder && holder.pubkey !== ev.pubkey) return { accepted: 0, failed: [{ url: 'fake', error: 'that username is taken' }] };
    for (const [h, e] of this.live) if (e.pubkey === ev.pubkey) this.live.delete(h);
    this.live.set(ev.channel!, ev);
    this.all.push(ev);
    return { accepted: 1, failed: [] };
  }
}

const PW = 'correct horse battery';

describe('accounts', () => {
  it('validates usernames, passwords and recovery codes', () => {
    expect(normaliseHandle(' @Nova_42 ')).toBe('nova_42');
    expect(handleProblem('nova_42')).toBeNull();
    expect(handleProblem('no')).toMatch(/3 to 24/);
    expect(handleProblem('Nova!')).toMatch(/lowercase/);
    expect(handleProblem('admin')).toMatch(/reserved/);
    expect(passwordProblem('short')).toMatch(/at least/);
    expect(passwordProblem('aaaaaaaaaaaa')).toMatch(/different/);
    expect(passwordProblem('mypassword123')).toMatch(/common/);
    expect(passwordProblem('nova_42 is great', 'nova_42')).toMatch(/username/);
    expect(passwordProblem(PW)).toBeNull();
    const code = newRecoveryCode(random);
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normaliseRecoveryCode(code.toLowerCase().replace(/-/g, ' '))).toBe(code.replace(/-/g, ''));
    expect(normaliseRecoveryCode('ABCD')).toBeNull();
    expect(newRecoveryCode(random)).not.toBe(code);
  });

  it('signs up, logs in on another device, and refuses a wrong password', async () => {
    const relay = new FakeRelay();
    const id = newIdentity(random);
    const code = await claimAccount(relay, id, 'nova', PW, random);
    expect(normaliseRecoveryCode(code)).not.toBeNull();
    const ev = relay.live.get('nova')!;
    // What relays store holds no readable secret.
    expect(ev.content).not.toContain(id.seed);
    expect(ev.content).not.toContain(id.x25519Priv);
    expect(parseAccount(ev)!.password.N).toBe(1 << 16);
    const again = await logIn(relay, 'nova', PW);
    expect(again.pubkey).toBe(id.pubkey);
    expect(again.x25519Priv).toBe(id.x25519Priv);
    await expect(logIn(relay, 'nova', 'not my password at all')).rejects.toThrow('Wrong password');
    await expect(logIn(relay, 'nobody', PW)).rejects.toThrow('No account');
    await expect(claimAccount(relay, newIdentity(random), 'nova', PW, random)).rejects.toThrow('taken');
  }, 30000);

  it('forgot password: the recovery code sets a new password and keeps the same identity', async () => {
    const relay = new FakeRelay();
    const id = newIdentity(random);
    const code = await claimAccount(relay, id, 'ada', PW, random);
    await expect(recoverAccount(relay, 'ada', newRecoveryCode(random), 'a brand new passphrase', random)).rejects.toThrow('doesn’t open');
    const back = await recoverAccount(relay, 'ada', code.toLowerCase(), 'a brand new passphrase', random);
    expect(back.pubkey).toBe(id.pubkey);
    expect((await logIn(relay, 'ada', 'a brand new passphrase')).pubkey).toBe(id.pubkey);
    await expect(logIn(relay, 'ada', PW)).rejects.toThrow('Wrong password');
    // The same code still works for the next time.
    expect((await recoverAccount(relay, 'ada', code, 'third passphrase here', random)).pubkey).toBe(id.pubkey);
    // An older copy (someone saved it) still opens with the old password: changing it can't undo a leak.
    expect((await openWithPassword(relay.all[0], PW))?.pubkey).toBe(id.pubkey);
  }, 30000);

  it('changes password, replaces the recovery code, and finds the account by key', async () => {
    const relay = new FakeRelay();
    const id = newIdentity(random);
    const oldCode = await claimAccount(relay, id, 'kai', PW, random);
    await changePassword(relay, id, 'blue river morning tea', random);
    expect((await logIn(relay, 'kai', 'blue river morning tea')).pubkey).toBe(id.pubkey);
    const code = await newRecovery(relay, id, random);
    await expect(recoverAccount(relay, 'kai', oldCode, 'another passphrase', random)).rejects.toThrow('doesn’t open');
    expect((await recoverAccount(relay, 'kai', code, 'another passphrase', random)).pubkey).toBe(id.pubkey);
    expect((await accountOf(relay, id.pubkey))!.channel).toBe('kai');
    await expect(changePassword(relay, newIdentity(random), PW, random)).rejects.toThrow('no username');
  }, 60000);
});

describe('accounts made by the Go bots', () => {
  it('open with the same password and recovery code (byte-compatible formats)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fx = require('./fixtures/go-account.json') as { event: CommunityEvent; password: string; recovery_code: string };
    expect(verifyEvent(fx.event)).toBe(true);
    const a = await openWithPassword(fx.event, fx.password);
    expect(a?.pubkey).toBe(fx.event.pubkey);
    const { openWithRecovery } = await import('../src/core/account');
    expect(openWithRecovery(fx.event, fx.recovery_code)?.x25519Priv).toBe(a?.x25519Priv);
    expect(await openWithPassword(fx.event, 'not the password')).toBeNull();
  }, 30000);
});
