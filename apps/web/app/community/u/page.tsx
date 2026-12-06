'use client';
// A public profile link: /community/u/#<username or key>. Opens for anyone,
// with or without an account; everything shown is signed and checked here.
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { newIdentity } from '@core/community';
import { lookupAccounts } from '@core/account';
import type { Author, FeedItem } from '@core/socialClient';
import { SocialClient } from '@core/socialClient';
import { loadIdentity, random, relayPool } from '@/lib/community';
import { Wordmark } from '@/lib/auth';
import { Avatar, errText, nameOf } from '@/lib/communityUi';
import { ReadOnlyPost } from '@/lib/publicView';

const KEY = /^[A-Za-z0-9_-]{43}$/;

export default function PublicProfile() {
  const social = useMemo(() => (typeof window === 'undefined' ? null : new SocialClient(relayPool(), () => anon, random)), []);
  const [state, setState] = useState<{ author: Author; handle: string | null; posts: FeedItem[]; followers: number } | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    setSignedIn(!!loadIdentity());
    const want = decodeURIComponent(window.location.hash.replace(/^#@?/, ''));
    if (!social || !want) { setState(null); return; }
    (async () => {
      try {
        let pubkey = KEY.test(want) ? want : null;
        let handle: string | null = pubkey ? null : want.toLowerCase();
        if (!pubkey) pubkey = (await lookupAccounts(social.pool, handle!))[0]?.pubkey ?? null;
        if (!pubkey) { setState(null); return; }
        await social.loadProfiles([pubkey], true);
        const author = social.author(pubkey);
        document.title = `${nameOf(author)}${handle ? ` (@${handle})` : ''} on Collective`;
        const [posts, counts] = await Promise.all([social.postsBy(pubkey).catch(() => []), social.followers(pubkey).catch(() => null)]);
        setState({ author, handle, posts, followers: counts?.followers ?? 0 });
      } catch (e) { setErr(errText(e)); setState(null); }
    })();
  }, [social]);

  return (
    <div className="fx ig">
      <main className="ig-public">
        <header className="ig-public-top">
          <Link href="/" aria-label="Collective home"><Wordmark size={26} /></Link>
          <Link className="ig-btn" href={signedIn ? '/community/' : `/community/?signup${state?.handle ? `&ref=${state.handle}` : ''}`}>{signedIn ? 'Open Collective' : 'Join Collective'}</Link>
        </header>
        {state === undefined ? <div className="ig-empty">Loading from relays…</div>
          : !state || !social ? <div className="ig-empty">{err ?? 'No one with that name is on the relays this site uses.'}</div>
            : (
              <>
                <div className="ig-public-prof">
                  <Avatar a={state.author} size={72} />
                  <div>
                    <b>{nameOf(state.author)}</b>{state.author.profile?.bot ? <span className="fx-bot">Automated</span> : null}
                    {state.handle ? <div className="h">@{state.handle}</div> : null}
                    <div className="h">{state.posts.length} posts · {state.followers} followers</div>
                  </div>
                </div>
                {state.author.profile?.about ? <p className="ig-public-bio">{state.author.profile.about}</p> : null}
                {!signedIn ? <p className="ig-fine">Join free to follow {nameOf(state.author)}: a username and password, no email or phone number.</p> : null}
                {state.posts.map((r) => <ReadOnlyPost key={r.event.id} item={r} social={social} />)}
              </>
            )}
      </main>
    </div>
  );
}

const anon = newIdentity(random);
