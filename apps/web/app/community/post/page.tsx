'use client';
// A public link to one post: /community/post/#<event id>. It opens for
// anyone, with or without an account. The post is fetched from the relays
// and its signature checked in this browser, like everything else.
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { newIdentity } from '@core/community';
import type { FeedItem } from '@core/socialClient';
import { SocialClient } from '@core/socialClient';
import { loadIdentity, random, relayPool } from '@/lib/community';
import { Wordmark } from '@/lib/auth';
import { errText, nameOf } from '@/lib/communityUi';
import { ReadOnlyPost } from '@/lib/publicView';

export default function PublicPost() {
  // Reading needs no account: a throwaway key that never publishes.
  const social = useMemo(() => (typeof window === 'undefined' ? null : new SocialClient(relayPool(), () => anon, random)), []);
  const [post, setPost] = useState<FeedItem | null | undefined>(undefined);
  const [replies, setReplies] = useState<FeedItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    setSignedIn(!!loadIdentity());
    const id = window.location.hash.replace(/^#/, '');
    if (!social) return;
    (async () => {
      try {
        const p = await social.postById(id);
        setPost(p);
        if (p) {
          document.title = `${nameOf((p.original ?? p).author)} on Collective`;
          setReplies(await social.replies((p.original ?? p).event.id));
        }
      } catch (e) { setErr(errText(e)); setPost(null); }
    })();
  }, [social]);

  return (
    <div className="fx ig">
      <main className="ig-public">
        <header className="ig-public-top">
          <Link href="/" aria-label="Collective home"><Wordmark size={26} /></Link>
          <Link className="ig-btn" href={signedIn ? '/community/' : '/community/?signup'}>{signedIn ? 'Open Collective' : 'Join Collective'}</Link>
        </header>
        {post === undefined ? <div className="ig-empty">Loading from relays…</div>
          : !post || !social ? <div className="ig-empty">{err ?? 'This post isn’t on the relays this site uses. It may have been deleted, or the relay restarted.'}</div>
            : (
              <>
                <ReadOnlyPost item={post} social={social} />
                {replies.length ? <h2 className="ig-public-h">Replies</h2> : null}
                {replies.map((r) => <ReadOnlyPost key={r.event.id} item={r} social={social} />)}
                <p className="ig-fine">Signed by its author and checked in your browser. {signedIn ? '' : 'Join free to like, reply and follow: a username and password, no email or phone number.'}</p>
              </>
            )}
      </main>
    </div>
  );
}

const anon = newIdentity(random);
