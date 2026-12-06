'use client';
// Opened by scanning a new device's QR code (see lib/auth.tsx QrLogin and
// core/deviceLink.ts). The #fragment holds the new device's one-time
// public key; it never reaches a server. After the person checks the code
// and confirms, this device sends the account to that key, encrypted.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { CommunityIdentity } from '@core/community';
import { LinkOffer, linkCode, linkMessage, parseLink } from '@core/deviceLink';
import { loadHandle, loadIdentity, makeClient, random } from '@/lib/community';
import { Wordmark } from '@/lib/auth';
import { errText } from '@/lib/communityUi';

export default function LinkDevice() {
  const [offer, setOffer] = useState<LinkOffer | null | undefined>(undefined);
  const [id, setId] = useState<CommunityIdentity | null>(null);
  const [state, setState] = useState<'ask' | 'sending' | 'done' | string>('ask');
  useEffect(() => {
    setId(loadIdentity());
    const h = window.location.hash;
    // Read once, then drop the one-time key from the address bar and history
    // (an effect can run twice; the second run finds no fragment).
    if (h) { setOffer(parseLink(h)); history.replaceState(null, '', window.location.pathname); }
    else setOffer((o) => (o === undefined ? null : o));
  }, []);
  const handle = typeof window === 'undefined' ? null : loadHandle();

  let body: React.ReactNode;
  if (offer === undefined) body = null;
  else if (!offer) body = <p className="ig-sub">This link isn’t a device link, or it was cut short. Scan the code again.</p>;
  else if (!id) body = <><p className="ig-sub">Log in on this device first, then scan the code again.</p><Link className="ig-btn" href="/community">Log in</Link></>;
  else if (state === 'done') body = <><h2 className="ig-h">Sent</h2><p className="ig-sub">The other device will ask to log in as {handle ? `@${handle}` : 'you'}. You can close this page.</p><Link className="ig-link" href="/community">Back to Collective</Link></>;
  else body = (
    <>
      <h2 className="ig-h">Log in on another device?</h2>
      <p className="ig-sub">The other screen must show this code:</p>
      <div className="ig-code" aria-label="Device code">{linkCode(offer)}</div>
      <p className="ig-fine">Only continue if the codes match and you are setting up that device yourself. It will get full access to {handle ? `@${handle}` : 'your account'}, as if you had typed your password there. Remove it later in Settings → Devices.</p>
      {state !== 'ask' && state !== 'sending' ? <div className="ig-err" role="alert">{state}</div> : null}
      <button className="ig-btn" disabled={state === 'sending'} onClick={async () => {
        setState('sending');
        try {
          await makeClient(id).pool.publish(linkMessage(id, offer, handle, Math.floor(Date.now() / 1000), random));
          setState('done');
        } catch (e) { setState(errText(e)); }
      }}>{state === 'sending' ? 'Sending…' : 'Codes match, log it in'}</button>
      <Link className="ig-link small" href="/community">Cancel</Link>
    </>
  );
  return (
    <div className="fx ig">
      <div className="ig-auth-page">
        <div className="ig-auth"><div className="ig-card"><Wordmark />{body}</div></div>
      </div>
    </div>
  );
}
