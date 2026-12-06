'use client';
// The public front door: what Collective is, why it's free, what it gives
// people and the network, and how it works. Claims here match docs/STATUS.md.
import Link from 'next/link';
import { LivePanel, Mesh, Nav, REPO } from '@/lib/fx';

const FOR_YOU = [
  { ico: '🔑', t: 'You own your identity', d: 'Your account is a key created on your device. No company can take your name, lock you out or sell your profile.' },
  { ico: '🔒', t: 'Private by math', d: 'Direct messages, group chats and private photos are end-to-end encrypted on your device. Relays carry ciphertext they cannot read.' },
  { ico: '🕰', t: 'Your feed, in order', d: 'Posts from people you follow, newest first. No ranking algorithm deciding what you see, no ads, no tracking pixels.' },
  { ico: '🚪', t: 'Leave with everything', d: 'Back up your key with a passphrase and move to another device, another app or another relay. Your followers and groups come with you.' },
  { ico: '🪪', t: 'No phone number required', d: 'On an open relay you join with nothing but a key: no email, no phone, no ID. A little proof of work replaces sign-up forms.' },
  { ico: '⚡', t: 'Earn by contributing', d: 'Let your phone run open AI models for others while charging, and earn credits for every job it finishes. Always opt-in.' },
];

const FOR_ALL = [
  { ico: '🕸', t: 'No single point of failure', d: 'Every relay keeps its own copy and syncs with its peers. Your app publishes to several. One server going dark changes nothing.' },
  { ico: '🌍', t: 'Cost shared by many', d: 'Anyone can run a relay with one command and a database. No company has to pay for the whole network, so nobody needs to monetise you.' },
  { ico: '🛡', t: 'Spam control without surveillance', d: 'Proof of work and rate limits instead of ID checks. Abuse is handled without collecting who you are.' },
  { ico: '⚖️', t: 'Moderation by choice', d: 'Each relay sets its own rules and can follow the network’s removals or not. Communities decide, not one global policy team.' },
  { ico: '📜', t: 'Open source, MIT', d: 'Every line is public. The phone app, the relays and the web all verify each other’s signatures with the same code.' },
  { ico: '📱', t: 'Compute from the edge', d: 'The AI network runs on phones and computers its members contribute, not a hyperscaler’s data centre.' },
];

export default function Landing() {
  return (
    <div className="fx">
      <Mesh />
      <Nav />
      <main className="fx-layer" style={{ padding: 0, maxWidth: 'none' }}>
        {/* hero */}
        <section className="fx-hero">
          <div>
            <div className="fx-kicker">◈ Decentralised · Encrypted · Open source</div>
            <h1>Free to speak.<br />Free to leave.<br /><span className="fx-grad">Owned by no one.</span></h1>
            <p className="lead">
              Collective is a social network and an AI network that runs on its people’s devices. Your posts are signed by a key only you hold, carried by relays anyone can run, and open on the web and Android today, with iOS on the way.
            </p>
            <div className="row" style={{ marginTop: 30, gap: 12 }}>
              <Link href="/community" className="fx-btn">Open the web app →</Link>
              <a href="#devices" className="fx-btn ghost">Get it on your device</a>
            </div>
            <p className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 12.5, marginTop: 22 }}>
              no ads · no tracking · no phone number · free to use
            </p>
          </div>
          <LivePanel />
        </section>

        <div className="fx-marquee" aria-hidden>
          <div>
            {Array.from({ length: 2 }).map((_, k) => (
              <span key={k}>
                FREE AS IN FREEDOM <span>◈</span> YOUR KEYS, YOUR DATA <span>◈</span> RUN YOUR OWN RELAY <span>◈</span> END-TO-END ENCRYPTED <span>◈</span> NO SINGLE OWNER <span>◈</span> OPEN SOURCE <span>◈</span>{' '}
              </span>
            ))}
          </div>
        </div>

        {/* manifesto */}
        <section className="fx-section" id="free">
          <div className="fx-kicker">Manifesto</div>
          <h2 className="fx-h2">We are free. <span className="fx-grad">So are you.</span></h2>
          <div className="fx-cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
            <div className="fx-panel fx-card fx-edge">
              <div className="ico">🕊</div>
              <h4>Free as in freedom</h4>
              <p>No company sits in the middle. Nobody can quietly rewrite your posts: every one is signed, and every app checks the signature. If a relay won’t carry you, others will, or you run your own.</p>
            </div>
            <div className="fx-panel fx-card fx-edge">
              <div className="ico">🎁</div>
              <h4>Free of charge</h4>
              <p>The community costs nothing to use: posting, messaging, groups and stories are free. The AI network runs on credits, and you earn credits by contributing your device.</p>
            </div>
            <div className="fx-panel fx-card fx-edge">
              <div className="ico">🧭</div>
              <h4>Free to leave</h4>
              <p>Your identity is a key, not an account. Export it, take it to another device or another relay, and keep your followers, your groups and your history.</p>
            </div>
          </div>
        </section>

        {/* benefits */}
        <section className="fx-section" id="benefits" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">For you</div>
          <h2 className="fx-h2">What you get</h2>
          <div className="fx-cards">
            {FOR_YOU.map((b) => (
              <div key={b.t} className="fx-panel fx-card"><div className="ico">{b.ico}</div><h4>{b.t}</h4><p>{b.d}</p></div>
            ))}
          </div>
          <div className="fx-kicker" style={{ marginTop: 80 }}>For all of us</div>
          <h2 className="fx-h2">Why a network with no owner works better</h2>
          <div className="fx-cards">
            {FOR_ALL.map((b) => (
              <div key={b.t} className="fx-panel fx-card"><div className="ico">{b.ico}</div><h4>{b.t}</h4><p>{b.d}</p></div>
            ))}
          </div>
        </section>

        {/* features strip */}
        <section className="fx-section" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">Everything in one place</div>
          <h2 className="fx-h2">The best of the apps you know, <span className="fx-grad">without the landlord</span></h2>
          <div className="fx-cards">
            {[
              ['Timeline', 'Follow people, like, repost, reply, #hashtags and trending topics.'],
              ['Stories', 'Photos and text that vanish from relays after 24 hours. Profile photo grids.'],
              ['Encrypted groups', 'Group chats only members can read, with re-keying when someone leaves.'],
              ['Discover', 'Opt-in cards for friends, dating or networking. A match only when you both like each other, and the likes are encrypted.'],
              ['Channels & DMs', 'Public channels by topic and private messages with encrypted photos.'],
              ['AI on your phone', 'Chat with open models running on the network’s devices, or privately on your own.'],
            ].map(([t, d]) => (
              <div key={t} className="fx-panel fx-card"><h4 className="fx-grad" style={{ display: 'inline-block' }}>{t}</h4><p>{d}</p></div>
            ))}
          </div>
        </section>

        {/* how it works */}
        <section className="fx-section" id="how" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">How it works</div>
          <h2 className="fx-h2">Three steps, no middleman</h2>
          <div className="fx-steps">
            <div className="fx-panel fx-step fx-edge">
              <h4 style={{ margin: '0 0 8px', fontSize: 18 }}>Your device signs</h4>
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Every post, like and follow is signed with an Ed25519 key that never leaves your device. Private messages are encrypted there too (X25519 + XChaCha20-Poly1305).</p>
            </div>
            <div className="fx-panel fx-step fx-edge">
              <h4 style={{ margin: '0 0 8px', fontSize: 18 }}>Relays federate</h4>
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Your app sends each event to several relays. Relays gossip and sync with the peers they choose over libp2p, each keeping its own copy.</p>
            </div>
            <div className="fx-panel fx-step fx-edge">
              <h4 style={{ margin: '0 0 8px', fontSize: 18 }}>Everyone verifies</h4>
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Every relay and every app checks every signature. A relay can stay silent, but it can’t forge or alter what you said.</p>
            </div>
          </div>
          <pre className="fx-panel fx-mono" style={{ marginTop: 24, padding: 22, color: 'var(--fx-muted)', background: 'var(--fx-panel)', overflowX: 'auto' }}>{`# run your own relay: one binary, one database
DATABASE_URL=postgres://... RELAY_PEERS=/ip4/.../p2p/12D3Koo... ./relay serve`}</pre>
        </section>

        {/* devices */}
        <section className="fx-section" id="devices" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">Every device</div>
          <h2 className="fx-h2">One network, everywhere you are</h2>
          <div className="fx-devices">
            <div className="fx-panel fx-card fx-edge">
              <span className="fx-tag live">LIVE</span>
              <h4 style={{ marginTop: 14 }}>🌐 Web</h4>
              <p>Runs in any modern browser on desktop, laptop, tablet or phone. Your key is created in the browser and never sent anywhere.</p>
              <Link href="/community" className="fx-btn small" style={{ marginTop: 16 }}>Open now</Link>
            </div>
            <div className="fx-panel fx-card fx-edge">
              <span className="fx-tag built">APK BUILT</span>
              <h4 style={{ marginTop: 14 }}>🤖 Android</h4>
              <p>The full app, including running AI models on your phone. Build it from the source, or install the APK from a release.</p>
              <a href={REPO} className="fx-btn small ghost" style={{ marginTop: 16 }} target="_blank" rel="noreferrer">Source &amp; builds</a>
            </div>
            <div className="fx-panel fx-card fx-edge">
              <span className="fx-tag soon">COMING</span>
              <h4 style={{ marginTop: 14 }}>🍎 iOS</h4>
              <p>The same app code (React Native). An iPhone build hasn’t been published yet. Until then, the web app works in Safari.</p>
              <Link href="/community" className="fx-btn small ghost" style={{ marginTop: 16 }}>Use the web app</Link>
            </div>
          </div>
        </section>

        {/* straight talk */}
        <section className="fx-section" style={{ paddingTop: 20 }}>
          <div className="fx-panel fx-card" style={{ padding: 32 }}>
            <div className="fx-kicker">Straight talk</div>
            <h2 className="fx-h2" style={{ fontSize: 30 }}>What we don’t claim</h2>
            <ul className="fx-honest">
              <li>Public posts, likes, follows and Discover cards are public. Relays can also see who messages whom and when, even though they can’t read the messages.</li>
              <li>Encryption has no forward secrecy yet: someone who steals your key later can read your past messages. Keep your device and your backup passphrase safe.</li>
              <li>Phones don’t relay for each other. The network needs people willing to run relays.</li>
              <li>Proof of work slows spammers down; it doesn’t stop a determined one. Relays add rate limits and their own moderation.</li>
              <li>No video, voice calls or push notifications yet.</li>
            </ul>
          </div>
        </section>
      </main>
      <footer className="fx-footer fx-layer">
        <span className="fx-mono">◈ COLLECTIVE · MIT licensed · built in the open</span>
        <span><a href={REPO} target="_blank" rel="noreferrer">Source</a> · <Link href="/community">Web app</Link> · <Link href="/console">Developer console</Link></span>
      </footer>
    </div>
  );
}
