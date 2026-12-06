'use client';
// Sign up, log in and forgot password, with no server that can read the
// account. The keys are made in this browser and published to the relays
// encrypted with the password (and, separately, with a recovery code shown
// once). Logging in fetches that encrypted copy and opens it here. Nobody
// can reset a password: the recovery code is the only way back.
import { useEffect, useRef, useState } from 'react';
import type { CommunityIdentity } from '@core/community';
import { fingerprint, newIdentity } from '@core/community';
import {
  claimAccount, handleProblem, isHandleFree, logIn, normaliseHandle, passwordProblem, recoverAccount,
  lookupAccounts,
} from '@core/account';
import { clearInvite, invitedBy } from './share';
import { accountRelays, importBackup, relayPool, makeClient, random, relayUrls, saveHandle, saveIdentity } from './community';
import { errText } from './communityUi';
import { InterestPicker } from './communityViews';
import { QrCode } from './qrCode';
import { LINK_TTL, linkCleanup, linkCode, linkUrl, newLinkKey, receiveLink } from '@core/deviceLink';

type Mode = 'login' | 'signup' | 'forgot' | 'key' | 'qr';

export function Wordmark({ size = 34 }: { size?: number }) {
  return <div className="ig-word" style={{ fontSize: size }}>Collective</div>;
}

function Pw({ value, onChange, placeholder, auto }: { value: string; onChange: (s: string) => void; placeholder: string; auto: string }) {
  const [show, setShow] = useState(false);
  return (
    <div className="ig-pw">
      <input type={show ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} autoComplete={auto} />
      {value ? <button type="button" onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button> : null}
    </div>
  );
}

/** The recovery code, shown once after sign-up or when a new one is made. */
export function RecoveryCode({ code, handle, onDone, doneLabel = 'I saved it, continue' }: { code: string; handle: string; onDone: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <h2 className="ig-h">Save your recovery code</h2>
      <p className="ig-sub">If you forget your password, this code is the only way back into <b>@{handle}</b>. Nobody can reset it for you, not even us. Write it down or keep the file somewhere safe and offline.</p>
      <div className="ig-code" aria-label="Recovery code">{code}</div>
      <div className="row" style={{ gap: 8, justifyContent: 'center' }}>
        <button type="button" className="ig-btn ghost" onClick={async () => { await navigator.clipboard.writeText(code).catch(() => {}); setCopied(true); }}>{copied ? 'Copied' : 'Copy'}</button>
        <button type="button" className="ig-btn ghost" onClick={() => {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([`Collective recovery code for @${handle}\n\n${code}\n\nAnyone with this code and your username can take over your account. Keep it private.\n`], { type: 'text/plain' }));
          a.download = `collective-recovery-${handle}.txt`;
          a.click();
        }}>Download</button>
      </div>
      <label className="ig-check"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I’ve saved my recovery code</label>
      <button type="button" className="ig-btn" disabled={!saved} onClick={onDone}>{doneLabel}</button>
    </div>
  );
}

/**
 * The account card: log in, sign up (username → profile → recovery code),
 * forgot password, or restore from a key backup file.
 */
export function AuthCard({ onReady, initial = 'login' }: { onReady: (id: CommunityIdentity) => void; initial?: Mode }) {
  const [mode, setMode] = useState<Mode>(initial);
  const [handle, setHandle] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [interests, setInterests] = useState<string[]>(['news', 'tech']);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [made, setMade] = useState<{ id: CommunityIdentity; code: string } | null>(null);
  const [free, setFree] = useState<boolean | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [file, setFile] = useState('');
  const relays = useRef(accountRelays()).current;
  // One key per sign-up, kept if a try fails: when a relay accepted the
  // name but another said it was taken, retrying with another name moves
  // this same key to it, which frees the first name instead of leaving it
  // held by a key nobody has.
  const pending = useRef<CommunityIdentity | null>(null);
  const h = normaliseHandle(handle);

  useEffect(() => { setErr(null); }, [mode, step]);
  // Live username check while signing up.
  useEffect(() => {
    if (mode !== 'signup' || handleProblem(h)) { setFree(null); return; }
    let live = true;
    const t = setTimeout(() => { void isHandleFree(relays, h).then((f) => { if (live) setFree(f); }, () => live && setFree(null)); }, 450);
    return () => { live = false; clearTimeout(t); };
  }, [h, mode, relays]);

  const run = async (label: string, f: () => Promise<void>) => {
    setBusy(label); setErr(null);
    try { await f(); } catch (e) { setErr(errText(e)); } finally { setBusy(null); }
  };
  const finish = (id: CommunityIdentity, handleName: string | null) => { saveIdentity(id); saveHandle(handleName); onReady(id); };

  const signupProblem = handleProblem(h) ?? passwordProblem(pw, h) ?? (pw !== pw2 ? 'The passwords don’t match.' : null);

  let body: React.ReactNode;
  if (mode === 'login') {
    body = (
      <form onSubmit={(e) => { e.preventDefault(); void run('Unlocking…', async () => finish(await logIn(relays, h, pw), h)); }}>
        <input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="Username" aria-label="Username" autoComplete="username" autoCapitalize="none" />
        <Pw value={pw} onChange={setPw} placeholder="Password" auto="current-password" />
        <button className="ig-btn" type="submit" disabled={!h || !pw || !!busy}>{busy ?? 'Log in'}</button>
        <div className="ig-or"><span>OR</span></div>
        <button type="button" className="ig-link" onClick={() => setMode('qr')}>Log in with a QR code</button>
        <button type="button" className="ig-link small" onClick={() => setMode('key')}>Log in with a key backup file</button>
        <button type="button" className="ig-link small" onClick={() => setMode('forgot')}>Forgot password?</button>
      </form>
    );
  } else if (mode === 'signup' && step === 1) {
    body = (
      <form onSubmit={(e) => { e.preventDefault(); if (!signupProblem && free !== false) setStep(2); }}>
        <p className="ig-sub">Join the free network. No email or phone number.</p>
        {invitedBy() ? <p className="ig-fine">Invited by <b>@{invitedBy()}</b>: you’ll follow them when you join.</p> : null}
        <div className="ig-field">
          <input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="Username" aria-label="Username" autoComplete="username" autoCapitalize="none" maxLength={25} />
          {h.length >= 3 ? <span className={handleProblem(h) || free === false ? 'bad' : free ? 'ok' : ''}>{handleProblem(h) ? '✕' : free === null ? '…' : free ? '✓' : '✕'}</span> : null}
        </div>
        {h.length >= 3 && (handleProblem(h) || free === false) ? <div className="ig-hint bad">{handleProblem(h) ?? 'That username is taken.'}</div> : null}
        <Pw value={pw} onChange={setPw} placeholder="Password (10+ characters)" auto="new-password" />
        <Pw value={pw2} onChange={setPw2} placeholder="Confirm password" auto="new-password" />
        {pw && passwordProblem(pw, h) ? <div className="ig-hint bad" role="alert">{passwordProblem(pw, h)}</div>
          : pw2 && pw !== pw2 ? <div className="ig-hint bad" role="alert">The passwords don’t match.</div> : null}
        <p className="ig-fine">Your keys are encrypted with your password in this browser, then stored on the relays. The password never leaves your device and can’t be reset, so you’ll get a recovery code next.</p>
        <button className="ig-btn" type="submit" disabled={!!signupProblem || free === false}>Next</button>
      </form>
    );
  } else if (mode === 'signup' && step === 2) {
    body = (
      <form onSubmit={(e) => {
        e.preventDefault();
        void run('Creating your account…', async () => {
          const id = (pending.current ??= newIdentity(random));
          const c = await claimAccount(relays, id, h, pw, random);
          const social = makeClient(id);
          try { await social.setProfile(name.trim() || h, ''); if (interests.length) await social.setInterests(interests); } catch { /* the profile can be published later */ }
          // Joined from someone's invite link: follow them, so the feed isn't empty.
          const ref = invitedBy();
          if (ref && ref !== h) {
            try { const inviter = (await lookupAccounts(relays, ref))[0]?.pubkey; if (inviter) await social.setFollowing(inviter, true); } catch { /* following can be done later */ }
          }
          clearInvite();
          setMade({ id, code: c }); setStep(3);
        });
      }}>
        <p className="ig-sub">How should people see you, <b>@{h}</b>?</p>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" maxLength={40} />
        <div className="ig-label">What are you into?</div>
        <InterestPicker value={interests} onChange={setInterests} />
        <button className="ig-btn" type="submit" disabled={!!busy}>{busy ?? 'Create account'}</button>
        <button type="button" className="ig-link small" onClick={() => setStep(1)}>Back</button>
      </form>
    );
  } else if (mode === 'signup' && made) {
    body = <RecoveryCode code={made.code} handle={h} onDone={() => finish(made.id, h)} doneLabel="I saved it, open Collective" />;
  } else if (mode === 'forgot') {
    const p = !h ? 'Enter your username.' : passwordProblem(pw, h) ?? (pw !== pw2 ? 'The passwords don’t match.' : null);
    body = (
      <form onSubmit={(e) => { e.preventDefault(); void run('Checking your code…', async () => finish(await recoverAccount(relays, h, code, pw, random), h)); }}>
        <div className="ig-lockicon" aria-hidden>🔐</div>
        <h2 className="ig-h">Trouble logging in?</h2>
        <p className="ig-sub">Enter your username and the recovery code you saved when you signed up, then choose a new password.</p>
        <input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="Username" aria-label="Username" autoComplete="username" autoCapitalize="none" />
        <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Recovery code (XXXX-XXXX-…)" aria-label="Recovery code" autoComplete="off" spellCheck={false} className="mono" />
        <Pw value={pw} onChange={setPw} placeholder="New password" auto="new-password" />
        <Pw value={pw2} onChange={setPw2} placeholder="Confirm new password" auto="new-password" />
        {pw && p ? <div className="ig-hint bad" role="alert">{p}</div> : null}
        <button className="ig-btn" type="submit" disabled={!!p || !code || !!busy}>{busy ?? 'Reset password'}</button>
        <p className="ig-fine">Lost the code too? Then nobody can open the account: there is no company holding a copy of your keys. If you are still logged in on another device, make a new code in Settings there.</p>
        <button type="button" className="ig-link small" onClick={() => setMode('login')}>Back to log in</button>
      </form>
    );
  } else if (mode === 'qr') {
    body = <QrLogin onDone={finish} onBack={() => setMode('login')} />;
  } else {
    body = (
      <form onSubmit={(e) => { e.preventDefault(); void run('Decrypting…', async () => finish(await importBackup(file, pw), null)); }}>
        <p className="ig-sub">Restore a key you downloaded as an encrypted backup file.</p>
        <input type="file" accept="application/json,.json" onChange={async (e) => setFile(await e.target.files?.[0]?.text() ?? '')} aria-label="Backup file" />
        <Pw value={pw} onChange={setPw} placeholder="Backup passphrase" auto="current-password" />
        <button className="ig-btn" type="submit" disabled={!file || !pw || !!busy}>{busy ?? 'Restore'}</button>
        <button type="button" className="ig-link small" onClick={() => setMode('login')}>Back to log in</button>
      </form>
    );
  }

  return (
    <div className="ig-auth">
      <div className="ig-card">
        <Wordmark />
        {err ? <div className="ig-err" role="alert">{err}</div> : null}
        {body}
      </div>
      {step === 1 ? (
        <div className="ig-card ig-switch">
          {mode === 'signup' ? <>Have an account? <button className="ig-link inline" onClick={() => setMode('login')}>Log in</button></>
            : <>Don’t have an account? <button className="ig-link inline" onClick={() => { setMode('signup'); setStep(1); }}>Sign up</button></>}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Log in by scanning: this browser shows a one-time key as a QR code, a
 * logged-in phone scans it and sends the account, encrypted to that key.
 */
function QrLogin({ onDone, onBack }: { onDone: (id: CommunityIdentity, handle: string | null) => void; onBack: () => void }) {
  const [key, setKey] = useState(() => newLinkKey(random));
  const [started, setStarted] = useState(() => Date.now());
  const [got, setGot] = useState<ReturnType<typeof receiveLink>>(null);
  const [expired, setExpired] = useState(false);
  const pool = useRef(relayPool()).current;
  const url = typeof window === 'undefined' ? '' : linkUrl(`${window.location.origin}/community/link`, key);
  useEffect(() => {
    if (got) return;
    let live = true;
    const tick = async () => {
      if (Date.now() - started > LINK_TTL * 1000) { setExpired(true); return; }
      try {
        const r = receiveLink(key, await pool.inbox(key), Math.floor(Date.now() / 1000));
        if (r && live) { setGot(r); return; }
      } catch { /* relays unreachable: keep trying */ }
      if (live) t = setTimeout(tick, 2500);
    };
    let t = setTimeout(tick, 1500);
    return () => { live = false; clearTimeout(t); };
  }, [key, got, pool, started]);
  if (got) {
    return (
      <div>
        <h2 className="ig-h">Log in as {got.handle ? `@${got.handle}` : 'this account'}?</h2>
        <p className="ig-sub">Key fingerprint <span className="mono">{fingerprint(got.identity.pubkey)}</span>. Only continue if this is your account.</p>
        <button className="ig-btn" onClick={async () => {
          const p = relayPool();
          await p.publish(linkCleanup(got.identity, got.message, Math.floor(Date.now() / 1000))).catch(() => {});
          onDone(got.identity, got.handle);
        }}>Log in</button>
        <button type="button" className="ig-link small" onClick={() => { setGot(null); setKey(newLinkKey(random)); setStarted(Date.now()); }}>Not me</button>
      </div>
    );
  }
  return (
    <div style={{ textAlign: 'center' }}>
      <p className="ig-sub">On a phone where you’re logged in, scan this with the camera and confirm. Your password isn’t needed.</p>
      {expired ? (
        <button className="ig-btn" onClick={() => { setKey(newLinkKey(random)); setStarted(Date.now()); setExpired(false); }}>Make a new code</button>
      ) : (
        <>
          <div className="ig-qr-wrap"><QrCode text={url} label="QR code to log in from your phone" /></div>
          <p className="ig-fine">Check the phone shows <b className="mono">{linkCode({ pubkey: key.pubkey, x25519: key.x25519Pub })}</b></p>
          <p className="ig-fine">Waiting for your phone… <a className="ig-link inline" href={url} target="_blank" rel="noreferrer">or open the link on a logged-in device</a></p>
        </>
      )}
      <button type="button" className="ig-link small" onClick={onBack}>Back to log in</button>
    </div>
  );
}
