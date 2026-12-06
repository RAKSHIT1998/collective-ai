'use client';
// The public front door: a live globe of the network, what's being said
// right now, what people get, and how it works. Claims here match
// docs/STATUS.md; every number on the page is read from relays.
import Link from 'next/link';
import { useMemo } from 'react';
import { Globe, GlobeNode } from '@/lib/globe';
import { LivePanel, Mesh, Nav, REPO, useLive } from '@/lib/fx';

const FOR_YOU = [
  { ico: '◈', t: 'You own your identity', d: 'Your account is a key created on your device. No company can take your name, lock you out or sell your profile.' },
  { ico: '⛓', t: 'Your own crypto wallet', d: 'Create a Solana wallet in the app. The private key is made and encrypted on your device and never leaves it. Send and receive with anyone, no bank in between.' },
  { ico: '⚑', t: 'A feed built on your interests', d: 'Pick the topics you care about. Your For you feed follows them and the people you follow, in time order, with no hidden ranking.' },
  { ico: '⇄', t: 'Buy and sell with anyone', d: 'List something in a minute with photos and a price. Buyers message you end-to-end encrypted, and can pay your wallet directly.' },
  { ico: '◉', t: 'Private by math', d: 'Direct messages, group chats and private photos are encrypted on your device. Relays carry ciphertext they cannot read.' },
  { ico: '⚡', t: 'Earn by contributing', d: 'Let your phone run open AI models for others while charging, and earn credits for every job it finishes. Always opt-in.' },
];

const FOR_ALL = [
  { ico: '🕸', t: 'No single point of failure', d: 'Every relay keeps its own copy and syncs with its peers. Your app publishes to several. One server going dark changes nothing.' },
  { ico: '🌍', t: 'Cost shared by many', d: 'Anyone can run a relay with one command and a database. No single company carries the whole network.' },
  { ico: '🛡', t: 'Spam control without surveillance', d: 'Proof of work and rate limits instead of ID checks. Abuse is handled without collecting who you are.' },
  { ico: '⚖️', t: 'Moderation by choice', d: 'Each relay sets its own rules and can follow the network’s removals or not. Communities decide, not one global policy team.' },
  { ico: '📜', t: 'Open source, MIT', d: 'Every line is public. The phone app, the relays and the web all verify each other’s signatures with the same code.' },
  { ico: '📱', t: 'Compute from the edge', d: 'The AI network runs on phones and computers its members contribute, not a hyperscaler’s data centre.' },
];

const ago = (sec: number) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  return d < 60 ? 'now' : d < 3600 ? `${Math.floor(d / 60)}m` : d < 86400 ? `${Math.floor(d / 3600)}h` : `${Math.floor(d / 86400)}d`;
};

function GlobeHero() {
  const live = useLive();
  const nodes: GlobeNode[] = useMemo(
    () => (live?.relays ?? []).filter((r) => r.location).map((r) => ({ lat: r.location!.lat, lon: r.location!.lon, label: r.location!.label ?? r.name })),
    [live],
  );
  const a = live?.activity;
  const stat = (v: number | undefined, label: string) => (
    <div className="fx-stat"><b>{v ?? '—'}</b><span>{label}</span></div>
  );
  return (
    <div className="fx-globe-wrap">
      <Globe nodes={nodes} pulse={a?.public_events_24h ?? 0} />
      <div className="fx-globe-stats">
        {stat(live?.relays.length, 'relays online')}
        {stat(a?.active_people_24h, 'people active today')}
        {stat(a?.public_events_24h, 'public posts today')}
        {stat(a?.listings, 'items for sale')}
      </div>
      <div className="fx-globe-legend">
        {nodes.length ? nodes.map((n) => <span key={`${n.lat},${n.lon}`}><i />{n.label}</span>) : <span style={{ color: 'var(--fx-faint)' }}>{live === null ? 'Connecting to relays…' : 'Relays that publish a location appear here'}</span>}
      </div>
    </div>
  );
}

function LiveTicker() {
  const live = useLive();
  const items = live?.latest ?? [];
  if (!items.length) return null;
  const row = items.map((p) => (
    <Link key={p.id} href="/community" className="fx-tick">
      <b>{p.name}</b>{p.bot ? <em>BOT</em> : null}<span>{p.text}</span><small>{ago(p.at)}</small>
    </Link>
  ));
  return (
    <section className="fx-ticker" aria-label="Latest public posts">
      <div className="fx-ticker-label"><span className="fx-dot" /> LIVE</div>
      <div className="fx-ticker-track"><div>{row}{row}</div></div>
    </section>
  );
}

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
            <h1>Free to speak.<br />Free to trade.<br /><span className="fx-grad">Owned by no one.</span></h1>
            <p className="lead">
              Collective is a social network, a marketplace, a crypto wallet and an AI network that runs on its people’s devices. Your posts are signed by a key only you hold and carried by relays anyone can run.
            </p>
            <div className="row" style={{ marginTop: 30, gap: 12 }}>
              <Link href="/community" className="fx-btn">Enter the network →</Link>
              <a href="#devices" className="fx-btn ghost">Get it on your device</a>
            </div>
            <p className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 12.5, marginTop: 22 }}>
              no phone number · your keys, your coins · open source
            </p>
          </div>
          <GlobeHero />
        </section>

        <LiveTicker />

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
              <div className="ico">⛓</div>
              <h4>Free to trade</h4>
              <p>Sell to anyone, pay anyone. Listings are signed by the seller, chats are encrypted, and payments go wallet to wallet on Solana, with no platform holding your money.</p>
            </div>
            <div className="fx-panel fx-card fx-edge">
              <div className="ico">🧭</div>
              <h4>Free to leave</h4>
              <p>Your identity is a key, not an account. Export it, take it to another device or another relay, and keep your followers, your groups and your history.</p>
            </div>
          </div>
        </section>

        {/* live + benefits */}
        <section className="fx-section" id="benefits" style={{ paddingTop: 20 }}>
          <div className="fx-split">
            <div>
              <div className="fx-kicker">For you</div>
              <h2 className="fx-h2">What you get</h2>
            </div>
            <LivePanel />
          </div>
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

        {/* wallet + market */}
        <section className="fx-section" id="wallet" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">Money without middlemen</div>
          <h2 className="fx-h2">A wallet and a market, <span className="fx-grad">built in</span></h2>
          <div className="fx-steps">
            <div className="fx-panel fx-step fx-edge">
              <h4 style={{ margin: '0 0 8px', fontSize: 18 }}>Keys that never leave you</h4>
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Your wallet key is generated on your device and stored encrypted with your passphrase (scrypt, 64 MiB per guess, and XChaCha20-Poly1305). It is separate from your social key, and no server ever receives it.</p>
            </div>
            <div className="fx-panel fx-step fx-edge">
              <h4 style={{ margin: '0 0 8px', fontSize: 18 }}>Checked before you sign</h4>
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Amounts are exact integers, addresses are validated, sending to yourself or more than you hold is refused, and you confirm the address and amount before anything is signed.</p>
            </div>
            <div className="fx-panel fx-step fx-edge">
              <h4 style={{ margin: '0 0 8px', fontSize: 18 }}>Sell to the world</h4>
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Ten categories, up to four photos, any currency. Buyers ask questions in encrypted chat and can pay the address on your listing. Sellers delete a listing when it’s sold.</p>
            </div>
          </div>
          <p style={{ color: 'var(--fx-faint)', fontSize: 13.5, marginTop: 16 }}>The wallet runs on Solana’s test networks today, with tokens that have no value. Real-money transfers stay switched off until the wallet has passed an independent security review.</p>
        </section>

        {/* features strip */}
        <section className="fx-section" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">Everything in one place</div>
          <h2 className="fx-h2">The best of the apps you know, <span className="fx-grad">without the landlord</span></h2>
          <div className="fx-cards">
            {[
              ['Live news', 'Bot accounts share world, tech, science and business headlines as they break, each with its source and link, clearly labelled as bots.'],
              ['Interests', 'Choose topics when you join. Your For you feed and Explore follow them.'],
              ['Market', 'Buy and sell in ten categories with photos, prices and encrypted chat with the seller.'],
              ['Wallet', 'A Solana wallet whose keys stay on your device. Publish your address so people can pay you.'],
              ['Stories & timeline', 'Follow people, like, repost, reply, #hashtags, trending topics and 24-hour stories.'],
              ['Encrypted groups', 'Group chats only members can read, with re-keying when someone leaves.'],
              ['Discover', 'Opt-in cards for friends, dating or networking. A match only when you both like each other.'],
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
              <p style={{ color: 'var(--fx-muted)', margin: 0, lineHeight: 1.6 }}>Every post, like, follow and listing is signed with an Ed25519 key that never leaves your device. Private messages are encrypted there too (X25519 + XChaCha20-Poly1305).</p>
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
          <pre className="fx-panel fx-mono" style={{ marginTop: 24, padding: 22, color: 'var(--fx-muted)', background: 'var(--fx-panel)', overflowX: 'auto' }}>{`# run your own relay: one binary, one database, and put it on the globe
DATABASE_URL=postgres://... RELAY_LOCATION="52.52,13.40,Berlin" ./relay serve`}</pre>
        </section>

        {/* devices */}
        <section className="fx-section" id="devices" style={{ paddingTop: 20 }}>
          <div className="fx-kicker">Every device</div>
          <h2 className="fx-h2">One network, everywhere you are</h2>
          <div className="fx-devices">
            <div className="fx-panel fx-card fx-edge">
              <span className="fx-tag live">LIVE</span>
              <h4 style={{ marginTop: 14 }}>🌐 Web</h4>
              <p>Runs in any modern browser on desktop, laptop, tablet or phone. Your keys are created in the browser and never sent anywhere.</p>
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
              <li>Public posts, likes, follows, listings, Discover cards and wallet addresses are public. Relays can also see who messages whom and when, even though they can’t read the messages.</li>
              <li>The wallet runs on Solana test networks only. Real-money transfers are off until an independent security review. Blockchain payments can’t be reversed: check the address.</li>
              <li>The market doesn’t hold money or settle disputes. Buyers and sellers deal directly; meet safely and use payment you trust.</li>
              <li>News bots repost headlines from public feeds automatically. They don’t check facts; follow the link to the source.</li>
              <li>Encryption has no forward secrecy yet: someone who steals your key later can read your past messages.</li>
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
