'use client';
// The web community: the same protocol and client code as the phone app,
// in the browser. Timeline, explore, stories, Discover, encrypted messages
// and groups, profiles and relay choice. Everything shown is
// signature-checked here before it is displayed.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CommunityIdentity, Discover } from '@core/community';
import { fingerprint, parsePost } from '@core/community';
import type { RelayInfo } from '@core/relays';
import type { Author, Conversation, DiscoverCard, FeedItem, Group, GroupChatMessage, SocialClient, Stats, StoryGroup } from '@core/socialClient';
import { SocialClient as SC } from '@core/socialClient';
import {
  createIdentity, exportBackup, forgetIdentity, importBackup, loadIdentity, loadRelays, makeClient, normaliseRelay, relayUrls, saveRelays,
} from '@/lib/community';
import { COORDINATOR } from '@/lib/api';
import { Mesh, Nav } from '@/lib/fx';

type Tab = 'home' | 'explore' | 'discover' | 'messages' | 'groups' | 'profile' | 'relays';
const TABS: { k: Tab; ico: string; label: string; sm?: boolean }[] = [
  { k: 'home', ico: '⌂', label: 'Home' }, { k: 'explore', ico: '◎', label: 'Explore' }, { k: 'discover', ico: '♥', label: 'Discover' },
  { k: 'messages', ico: '✉', label: 'Messages' }, { k: 'groups', ico: '◈', label: 'Groups' }, { k: 'profile', ico: '◉', label: 'Profile' },
  { k: 'relays', ico: '⌬', label: 'Relays', sm: true },
];

const errText = (e: unknown) => (e as Error)?.message ?? 'Something went wrong.';
const ago = (sec: number) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return new Date(sec * 1000).toLocaleDateString();
};
const nameOf = (a: { profile: { name: string } | null }) => a.profile?.name ?? 'Unknown';

/** Re-encodes a picked image as a JPEG under the relays' limit (drops metadata). */
async function toJpeg(file: File): Promise<Uint8Array> {
  const bmp = await createImageBitmap(file);
  for (const [side, q] of [[1280, 0.8], [960, 0.7], [720, 0.6]] as const) {
    const s = Math.min(1, side / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * s); cv.height = Math.round(bmp.height * s);
    cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height);
    const blob: Blob | null = await new Promise((r) => cv.toBlob(r, 'image/jpeg', q));
    if (blob && blob.size <= 500 * 1024) return new Uint8Array(await blob.arrayBuffer());
  }
  throw new Error('That image is too large to share.');
}

function useInterval(fn: () => void, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') ref.current(); }, ms);
    return () => clearInterval(t);
  }, [ms]);
}

function Avatar({ a, size = 42 }: { a: Author; size?: number }) {
  const hue = parseInt(fingerprint(a.pubkey).slice(0, 4), 16) % 360;
  return (
    <div className="fx-av" style={{ width: size, height: size, fontSize: size * 0.42, background: `linear-gradient(135deg, hsl(${hue},80%,55%), hsl(${(hue + 60) % 360},80%,45%))` }}>
      {nameOf(a).slice(0, 1).toUpperCase()}
    </div>
  );
}

function Img({ load, alt }: { load: () => Promise<Uint8Array>; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let u: string | null = null;
    load().then((b) => { u = URL.createObjectURL(new Blob([b as BlobPart], { type: 'image/jpeg' })); setUrl(u); }).catch(() => setFailed(true));
    return () => { if (u) URL.revokeObjectURL(u); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (failed) return <div className="fx-imgs-missing" style={{ color: 'var(--fx-faint)', fontSize: 12 }}>photo unavailable</div>;
  return url ? <img src={url} alt={alt} /> : <div style={{ aspectRatio: '4/3', borderRadius: 12, background: 'rgba(120,160,255,.06)' }} />;
}

function RichText({ text, onTag }: { text: string; onTag: (t: string) => void }) {
  const parts = text.split(/((?:^|[^\p{L}\p{N}_])#[\p{L}\p{N}_]{1,32})/u);
  return (
    <p className="body">
      {parts.map((p, i) => {
        const m = p.match(/^([^#]*)#([\p{L}\p{N}_]{1,32})$/u);
        return m ? <span key={i}>{m[1]}<a href="#" onClick={(e) => { e.preventDefault(); onTag(m[2].toLowerCase()); }}>#{m[2]}</a></span> : <span key={i}>{p}</span>;
      })}
    </p>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fx-modal" onClick={onClose} role="dialog" aria-label={title}>
      <div className="fx-panel fx-edge" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
          <strong style={{ fontSize: 18 }}>{title}</strong>
          <button className="fx-btn small ghost" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- composer & posts

function Composer({ placeholder, onSend, maxPhotos = 4, compact }: {
  placeholder: string; onSend: (text: string, photos: Uint8Array[]) => Promise<void>; maxPhotos?: number; compact?: boolean;
}) {
  const [text, setText] = useState('');
  const [photos, setPhotos] = useState<{ bytes: Uint8Array; url: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const send = async () => {
    if (busy || (!text.trim() && !photos.length)) return;
    setBusy(true); setStatus('Signing and sending to relays…');
    try {
      await onSend(text, photos.map((p) => p.bytes));
      setText(''); setPhotos([]);
    } catch { /* caller reported */ } finally { setBusy(false); setStatus(''); }
  };
  return (
    <div className="fx-panel" style={{ padding: compact ? 10 : 16 }}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} rows={compact ? 1 : 3} maxLength={3600}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || compact) && !e.shiftKey) { e.preventDefault(); void send(); } }}
        style={{ resize: 'vertical', border: 0, background: 'transparent', boxShadow: 'none', padding: 4 }} aria-label={placeholder} />
      {photos.length ? (
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          {photos.map((p, i) => (
            <button key={p.url} onClick={() => setPhotos((x) => x.filter((_, j) => j !== i))} style={{ padding: 0, border: 0, background: 'none', cursor: 'pointer' }} aria-label="Remove photo">
              <img src={p.url} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} />
            </button>
          ))}
        </div>
      ) : null}
      <div className="row" style={{ justifyContent: 'space-between', marginTop: 8 }}>
        <div className="row">
          <input ref={file} type="file" accept="image/*" multiple hidden onChange={async (e) => {
            const fs = [...(e.target.files ?? [])].slice(0, maxPhotos - photos.length);
            e.target.value = '';
            try {
              const got = await Promise.all(fs.map(async (f) => { const bytes = await toJpeg(f); return { bytes, url: URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' })) }; }));
              setPhotos((p) => [...p, ...got].slice(0, maxPhotos));
            } catch (x) { alert(errText(x)); }
          }} />
          <button className="fx-btn small ghost" onClick={() => file.current?.click()} disabled={photos.length >= maxPhotos} aria-label="Add photos">🖼</button>
          <span style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{status}</span>
        </div>
        <button className="fx-btn small" onClick={send} disabled={busy || (!text.trim() && !photos.length)}>{busy ? 'Sending…' : 'Post'}</button>
      </div>
    </div>
  );
}

function PostCard({ item, stats, social, onPerson, onTag, onReply, onChanged, toast }: {
  item: FeedItem; stats?: Stats; social: SocialClient; onPerson: (k: string) => void; onTag: (t: string) => void;
  onReply: (x: { id: string; name: string }) => void; onChanged: () => void; toast: (s: string) => void;
}) {
  const shown = item.original ?? item;
  const body = parsePost(shown.event.content);
  const hearts = stats ? Object.values(stats.reactions).reduce((a, b) => a + b, 0) : 0;
  const act = async (f: () => Promise<unknown>, msg?: string) => {
    try { await f(); if (msg) toast(msg); onChanged(); } catch (e) { toast(errText(e)); }
  };
  return (
    <article className="fx-panel fx-post">
      {item.original ? <div className="meta" style={{ marginBottom: 8 }}>🔁 {nameOf(item.author)} reposted{item.event.content ? ` · “${item.event.content}”` : ''}</div> : null}
      <div className="row" style={{ alignItems: 'flex-start', gap: 14, flexWrap: 'nowrap' }}>
        <button onClick={() => onPerson(shown.author.pubkey)} style={{ border: 0, background: 'none', padding: 0, cursor: 'pointer' }} aria-label={`Open ${nameOf(shown.author)}`}>
          <Avatar a={shown.author} />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="meta"><b onClick={() => onPerson(shown.author.pubkey)}>{nameOf(shown.author)}</b> · <span className="fx-mono">{fingerprint(shown.author.pubkey)}</span> · {ago(shown.event.created_at)}{shown.event.reply_to ? ' · reply' : ''}</div>
          {body.text ? <RichText text={body.text} onTag={onTag} /> : null}
          {body.images.length ? (
            <div className={`fx-imgs ${body.images.length === 1 ? 'one' : ''}`}>
              {body.images.map((h) => <Img key={h} load={() => social.image(h)} alt="Photo" />)}
            </div>
          ) : null}
          <div className="acts">
            <button onClick={() => onReply({ id: shown.event.id, name: nameOf(shown.author) })}>💬 {stats?.replies ?? 0}</button>
            <button className={stats?.my_repost ? 'on' : ''} onClick={() => act(() => (stats?.my_repost ? social.remove(stats.my_repost) : social.repost(shown.event.id)), stats?.my_repost ? 'Repost removed' : 'Reposted to your followers')}>🔁 {stats?.reposts ?? 0}</button>
            <button className={`heart ${stats?.my_reaction ? 'on' : ''}`} onClick={() => act(() => (stats?.my_reaction ? social.remove(stats.my_reaction) : social.like(shown.event.id)))}>{stats?.my_reaction ? '♥' : '♡'} {hearts}</button>
            {item.mine && !item.original ? <button onClick={() => { if (confirm('Delete this post from every relay that receives the deletion?')) void act(() => social.remove(item.event.id), 'Deleted'); }}>🗑</button> : null}
          </div>
        </div>
      </div>
    </article>
  );
}

function Feed({ social, load, onPerson, onTag, top, empty, toast, composer = true }: {
  social: SocialClient; load: () => Promise<FeedItem[]>; onPerson: (k: string) => void; onTag: (t: string) => void;
  top?: React.ReactNode; empty: string; toast: (s: string) => void; composer?: boolean;
}) {
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [stats, setStats] = useState<Map<string, Stats>>(new Map());
  const [err, setErr] = useState<string | null>(null);
  const [reply, setReply] = useState<{ id: string; name: string } | null>(null);
  const refresh = useCallback(async () => {
    try {
      const got = await load();
      setItems(got);
      setStats(await social.stats([...new Set(got.map((i) => (i.original ?? i).event.id))]));
      setErr(null);
    } catch (e) { setErr(errText(e)); }
  }, [load, social]);
  useEffect(() => { void refresh(); }, [refresh]);
  useInterval(refresh, 10000);
  return (
    <div className="fx-feed">
      {top}
      {composer ? (
        <>
          {reply ? <div className="row" style={{ color: 'var(--fx-cyan)', fontSize: 13 }}>Replying to {reply.name} <button className="fx-btn small ghost" onClick={() => setReply(null)}>cancel</button></div> : null}
          <Composer placeholder={reply ? `Reply to ${reply.name}…` : 'What’s happening? #tags work'} onSend={async (t, p) => {
            try { await social.post(t, p, reply?.id); setReply(null); toast('Signed and sent to your relays'); await refresh(); } catch (e) { toast(errText(e)); throw e; }
          }} />
        </>
      ) : null}
      {err ? <div className="fx-panel" style={{ padding: 14, color: 'var(--fx-red)' }}>{err}</div> : null}
      {items === null ? <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>Syncing with relays…</div>
        : items.length === 0 ? <div className="fx-panel" style={{ padding: 28, color: 'var(--fx-muted)', textAlign: 'center' }}>{empty}</div>
          : items.map((i) => (
            <PostCard key={i.event.id} item={i} stats={stats.get((i.original ?? i).event.id)} social={social} onPerson={onPerson} onTag={onTag}
              onReply={(x) => { setReply(x); window.scrollTo({ top: 0, behavior: 'smooth' }); }} onChanged={refresh} toast={toast} />
          ))}
    </div>
  );
}

// ---------------------------------------------------------------- stories

function Stories({ social, toast }: { social: SocialClient; toast: (s: string) => void }) {
  const [groups, setGroups] = useState<StoryGroup[]>([]);
  const [open, setOpen] = useState<{ g: StoryGroup; i: number } | null>(null);
  const [adding, setAdding] = useState(false);
  const load = useCallback(async () => { try { setGroups(await social.stories()); } catch { /* feed shows errors */ } }, [social]);
  useEffect(() => { void load(); }, [load]);
  useInterval(load, 30000);
  const story = open ? open.g.stories[open.i] : null;
  const parts = story ? SC.storyParts(story) : null;
  return (
    <div className="fx-panel fx-stories">
      <button className="fx-story" onClick={() => setAdding(true)} aria-label="Add a story">
        <div style={{ width: 58, height: 58, borderRadius: '50%', border: '2px dashed var(--fx-line)', display: 'grid', placeItems: 'center', color: 'var(--fx-cyan)', fontSize: 26 }}>+</div>
        Your story
      </button>
      {groups.map((g) => (
        <button key={g.author.pubkey} className="fx-story" onClick={() => setOpen({ g, i: 0 })}>
          <div className="ring"><div style={{ borderRadius: '50%' }}><Avatar a={g.author} size={52} /></div></div>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>{g.author.pubkey === social.me ? 'You' : nameOf(g.author)}</span>
        </button>
      ))}
      {open && story && parts ? (
        <Modal title={`${nameOf(open.g.author)} · ${open.i + 1}/${open.g.stories.length}`} onClose={() => setOpen(null)}>
          <div onClick={() => (open.i + 1 < open.g.stories.length ? setOpen({ ...open, i: open.i + 1 }) : setOpen(null))} style={{ cursor: 'pointer' }}>
            {parts.images[0] ? <div className="fx-imgs one"><Img key={story.id} load={() => social.image(parts.images[0])} alt="Story" /></div> : null}
            {parts.text ? <p style={{ fontSize: 22, fontWeight: 700, margin: '14px 0 0' }}>{parts.text}</p> : null}
            <p style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{ago(story.created_at)} · disappears from relays 24 hours after posting</p>
          </div>
        </Modal>
      ) : null}
      {adding ? (
        <Modal title="New story" onClose={() => setAdding(false)}>
          <p style={{ color: 'var(--fx-muted)', fontSize: 14, marginTop: 0 }}>Public for 24 hours, then relays delete it. Anyone could have saved a copy before that.</p>
          <Composer placeholder="Say something (optional)" maxPhotos={1} onSend={async (t, p) => {
            try { await social.postStory(t, p[0] ?? null); setAdding(false); toast('Story live for 24 hours'); await load(); } catch (e) { toast(errText(e)); throw e; }
          }} />
        </Modal>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- explore

function Explore({ social, onPerson, tag, setTag, toast }: { social: SocialClient; onPerson: (k: string) => void; tag: string | null; setTag: (t: string | null) => void; toast: (s: string) => void }) {
  const [trending, setTrending] = useState<{ tag: string; posts: number }[]>([]);
  const [q, setQ] = useState('');
  const [people, setPeople] = useState<Author[] | null>(null);
  useEffect(() => { void social.trending().then(setTrending).catch(() => setTrending([])); }, [social]);
  const load = useCallback(() => (tag ? social.tagged(tag) : social.explore()), [social, tag]);
  const top = (
    <>
      <div className="fx-panel" style={{ padding: 16 }}>
        <form onSubmit={async (e) => {
          e.preventDefault();
          const s = q.trim();
          if (!s) return;
          if (s.startsWith('#')) { setTag(s.slice(1).toLowerCase()); setPeople(null); return; }
          try { setPeople(await social.searchPeople(s)); } catch (x) { toast(errText(x)); }
        }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people, or #tag" aria-label="Search" />
        </form>
        {people ? (
          <div style={{ marginTop: 12 }}>
            {people.length === 0 ? <span style={{ color: 'var(--fx-faint)' }}>Nobody by that name on your relays.</span> : people.map((p) => (
              <button key={p.pubkey} onClick={() => onPerson(p.pubkey)} className="row" style={{ background: 'none', border: 0, color: 'var(--fx-text)', cursor: 'pointer', padding: '6px 0', width: '100%' }}>
                <Avatar a={p} size={32} /> <b>{nameOf(p)}</b> <span className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{fingerprint(p.pubkey)}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="row" style={{ marginTop: 12, gap: 8 }}>
          {tag ? <button className="fx-chip on" onClick={() => setTag(null)}>#{tag} ✕</button> : null}
          {trending.filter((t) => t.tag !== tag).map((t) => (
            <button key={t.tag} className="fx-chip" onClick={() => setTag(t.tag)}>#{t.tag} <span style={{ color: 'var(--fx-faint)' }}>{t.posts}</span></button>
          ))}
          {!trending.length && !tag ? <span style={{ color: 'var(--fx-faint)', fontSize: 13 }}>No trending tags in the last day yet.</span> : null}
        </div>
      </div>
    </>
  );
  return <Feed key={tag ?? ''} social={social} load={load} onPerson={onPerson} onTag={setTag} top={top} toast={toast} composer={false}
    empty={tag ? `Nothing tagged #${tag} yet.` : 'Nothing here yet. Be the first to post.'} />;
}

// ---------------------------------------------------------------- profile

function Profile({ social, pubkey, onTag, onMessage, toast, onPerson }: {
  social: SocialClient; pubkey: string; onTag: (t: string) => void; onMessage: (k: string) => void; toast: (s: string) => void; onPerson: (k: string) => void;
}) {
  const me = pubkey === social.me;
  const [author, setAuthor] = useState<Author>({ pubkey, profile: null });
  const [counts, setCounts] = useState<{ following: number; followers: number } | null>(null);
  const [following, setFollowing] = useState(false);
  const [items, setItems] = useState<FeedItem[]>([]);
  const [view, setView] = useState<'grid' | 'posts'>('posts');
  const [edit, setEdit] = useState(false);
  const load = useCallback(async () => {
    await social.loadProfiles([pubkey], true);
    setAuthor(social.author(pubkey));
    setCounts(await social.followers(pubkey).catch(() => null));
    if (!me) setFollowing((await social.myFollowing()).includes(pubkey));
    setItems(await social.postsBy(pubkey).catch(() => []));
  }, [social, pubkey, me]);
  useEffect(() => { void load(); }, [load]);
  const photos = items.filter((i) => !i.original).flatMap((i) => parsePost(i.event.content).images);
  return (
    <div className="fx-feed">
      <div className="fx-panel fx-edge" style={{ padding: 24 }}>
        <div className="row" style={{ gap: 18, flexWrap: 'nowrap' }}>
          <Avatar a={author} size={84} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-.02em' }}>{nameOf(author)}</div>
            <div className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 12 }}>key {fingerprint(pubkey)}</div>
            {counts ? <div style={{ color: 'var(--fx-muted)', marginTop: 6 }}><b style={{ color: 'var(--fx-text)' }}>{counts.followers}</b> followers · <b style={{ color: 'var(--fx-text)' }}>{counts.following}</b> following</div> : null}
          </div>
        </div>
        {author.profile?.about ? <p style={{ color: 'var(--fx-muted)', marginBottom: 0 }}>{author.profile.about}</p> : null}
        {author.profile?.discover ? <p style={{ color: 'var(--fx-violet)', fontSize: 13 }}>♥ On Discover for {author.profile.discover.intent}{author.profile.discover.area ? ` · ${author.profile.discover.area}` : ''}</p> : null}
        <div className="row" style={{ marginTop: 16 }}>
          {me ? <button className="fx-btn small ghost" onClick={() => setEdit(true)}>Edit profile</button> : <>
            <button className={`fx-btn small ${following ? 'ghost' : ''}`} onClick={async () => {
              try { await social.setFollowing(pubkey, !following); setFollowing(!following); toast(following ? 'Unfollowed' : 'Following: their posts are in your timeline'); setCounts(await social.followers(pubkey).catch(() => counts)); } catch (e) { toast(errText(e)); }
            }}>{following ? 'Following ✓' : 'Follow'}</button>
            <button className="fx-btn small ghost" onClick={() => onMessage(pubkey)}>Message 🔒</button>
          </>}
        </div>
      </div>
      <div className="row">
        <button className={`fx-chip ${view === 'posts' ? 'on' : ''}`} onClick={() => setView('posts')}>Posts {items.length}</button>
        <button className={`fx-chip ${view === 'grid' ? 'on' : ''}`} onClick={() => setView('grid')}>Photos {photos.length}</button>
      </div>
      {view === 'grid' ? (
        photos.length ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
          {photos.map((h) => <div key={h} className="fx-imgs one" style={{ marginTop: 0 }}><Img load={() => social.image(h)} alt="Photo" /></div>)}
        </div> : <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>No photos yet.</div>
      ) : items.length ? items.map((i) => (
        <PostCard key={i.event.id} item={i} social={social} onPerson={onPerson} onTag={onTag} onReply={() => {}} onChanged={load} toast={toast} />
      )) : <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>No posts yet.</div>}
      {edit ? <EditProfile social={social} onClose={() => { setEdit(false); void load(); }} toast={toast} /> : null}
    </div>
  );
}

function EditProfile({ social, onClose, toast }: { social: SocialClient; onClose: () => void; toast: (s: string) => void }) {
  const cur = social.author(social.me).profile;
  const [name, setName] = useState(cur?.name ?? '');
  const [about, setAbout] = useState(cur?.about ?? '');
  return (
    <Modal title="Edit profile" onClose={onClose}>
      <label>Name</label><input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      <label>About</label><textarea value={about} onChange={(e) => setAbout(e.target.value)} maxLength={280} rows={3} />
      <p style={{ color: 'var(--fx-faint)', fontSize: 12 }}>Your profile is public and signed by your key. Names aren’t unique: people check your key fingerprint.</p>
      <button className="fx-btn" onClick={async () => { try { await social.setProfile(name, about); toast('Profile published'); onClose(); } catch (e) { toast(errText(e)); } }}>Publish</button>
    </Modal>
  );
}

// ---------------------------------------------------------------- discover

const INTENTS: Discover['intent'][] = ['friends', 'dating', 'networking'];

function DiscoverView({ social, onMessage, toast }: { social: SocialClient; onMessage: (k: string) => void; toast: (s: string) => void }) {
  const [intent, setIntent] = useState<Discover['intent']>('friends');
  const [cards, setCards] = useState<DiscoverCard[] | null>(null);
  const [matches, setMatches] = useState<Author[]>([]);
  const [edit, setEdit] = useState(false);
  const load = useCallback(async () => {
    try { await social.syncInbox(); setCards(await social.discover(intent)); setMatches(await social.matches()); } catch (e) { toast(errText(e)); setCards([]); }
  }, [social, intent, toast]);
  useEffect(() => { void load(); }, [load]);
  const top = cards?.[0];
  return (
    <div className="fx-feed">
      <div className="row">{INTENTS.map((i) => <button key={i} className={`fx-chip ${intent === i ? 'on' : ''}`} onClick={() => setIntent(i)}>{i[0].toUpperCase() + i.slice(1)}</button>)}
        <button className="fx-chip" style={{ marginLeft: 'auto' }} onClick={() => setEdit(true)}>✎ My card</button></div>
      {matches.length ? (
        <div className="fx-panel" style={{ padding: 16 }}>
          <div className="fx-kicker" style={{ marginBottom: 10 }}>Matches</div>
          <div className="row" style={{ gap: 16 }}>
            {matches.map((m) => (
              <button key={m.pubkey} className="fx-story" onClick={() => onMessage(m.pubkey)}>
                <div className="ring"><div style={{ borderRadius: '50%' }}><Avatar a={m} size={52} /></div></div>{nameOf(m)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {cards === null ? <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>Looking across relays…</div> : !top ? (
        <div className="fx-panel" style={{ padding: 32, textAlign: 'center', color: 'var(--fx-muted)' }}>No more cards for {intent}. Only people who opted in appear here.</div>
      ) : (
        <div className="fx-panel fx-edge" style={{ padding: 0, overflow: 'hidden' }}>
          {top.card.photo ? <div className="fx-imgs one" style={{ marginTop: 0 }}><Img key={top.card.photo} load={() => social.image(top.card.photo!)} alt={nameOf(top.author)} /></div>
            : <div style={{ display: 'grid', placeItems: 'center', padding: 40, background: 'radial-gradient(circle, rgba(167,123,255,.25), transparent 70%)' }}><Avatar a={top.author} size={120} /></div>}
          <div style={{ padding: 22 }}>
            <div style={{ fontSize: 28, fontWeight: 800 }}>{nameOf(top.author)}</div>
            <div className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{top.card.area ? `${top.card.area} · ` : ''}key {fingerprint(top.author.pubkey)}</div>
            {top.card.bio ? <p style={{ fontSize: 16 }}>{top.card.bio}</p> : null}
            <div className="row">{(top.card.interests ?? []).map((t) => <span key={t} className="fx-chip">{t}</span>)}</div>
            <div className="row" style={{ marginTop: 20, gap: 12 }}>
              <button className="fx-btn ghost" style={{ flex: 1, justifyContent: 'center' }} onClick={() => { social.pass(top.author.pubkey); setCards((c) => c!.slice(1)); }}>✕ Pass</button>
              <button className="fx-btn" style={{ flex: 1, justifyContent: 'center' }} onClick={async () => {
                setCards((c) => c!.slice(1));
                try { if (await social.likePerson(top.author.pubkey)) { toast(`✨ It’s a match with ${nameOf(top.author)}!`); setMatches(await social.matches()); } else toast('Like sent privately'); } catch (e) { toast(errText(e)); }
              }}>♥ Like</button>
            </div>
          </div>
        </div>
      )}
      <p style={{ color: 'var(--fx-faint)', fontSize: 12.5 }}>A like is an encrypted message only the two of you can read; a match appears when you both like each other. Relays see that you messaged someone, not that it was a like.</p>
      {edit ? <EditCard social={social} onClose={() => { setEdit(false); void load(); }} toast={toast} /> : null}
    </div>
  );
}

function EditCard({ social, onClose, toast }: { social: SocialClient; onClose: () => void; toast: (s: string) => void }) {
  const d = social.author(social.me).profile?.discover;
  const [intent, setIntent] = useState<Discover['intent']>(d?.intent ?? 'friends');
  const [bio, setBio] = useState(d?.bio ?? '');
  const [interests, setInterests] = useState((d?.interests ?? []).join(', '));
  const [area, setArea] = useState(d?.area ?? '');
  const [photo, setPhoto] = useState(d?.photo);
  const file = useRef<HTMLInputElement>(null);
  const save = async (card: Discover | null) => { try { await social.setDiscover(card); toast(card ? 'Card published' : 'Removed from Discover'); onClose(); } catch (e) { toast(errText(e)); } };
  return (
    <Modal title="My Discover card" onClose={onClose}>
      <p style={{ color: 'var(--fx-muted)', fontSize: 13.5, marginTop: 0 }}>Your card is part of your public profile, visible on every relay. A city is enough; exact locations are never asked for.</p>
      <div className="row">{INTENTS.map((i) => <button key={i} className={`fx-chip ${intent === i ? 'on' : ''}`} onClick={() => setIntent(i)}>{i}</button>)}</div>
      <label>About you</label><textarea value={bio} onChange={(e) => setBio(e.target.value)} maxLength={500} rows={3} />
      <label>Interests (comma separated)</label><input value={interests} onChange={(e) => setInterests(e.target.value)} />
      <label>Area (optional)</label><input value={area} onChange={(e) => setArea(e.target.value)} maxLength={60} />
      <input ref={file} type="file" accept="image/*" hidden onChange={async (e) => {
        const f = e.target.files?.[0]; e.target.value = '';
        if (f) try { setPhoto(await social.uploadPhoto(await toJpeg(f))); toast('Photo uploaded'); } catch (x) { toast(errText(x)); }
      }} />
      <div className="row" style={{ marginTop: 14 }}>
        <button className="fx-btn small ghost" onClick={() => file.current?.click()}>{photo ? 'Change photo ✓' : 'Add photo'}</button>
        <button className="fx-btn small" onClick={() => save({ intent, bio, interests: interests.split(',').map((s) => s.trim()).filter(Boolean), area, photo })}>Save card</button>
        {d ? <button className="fx-btn small ghost" onClick={() => save(null)}>Remove me</button> : null}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- messages

function Messages({ social, openPeer, toast }: { social: SocialClient; openPeer: string | null; toast: (s: string) => void }) {
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  const [peer, setPeer] = useState<string | null>(openPeer);
  const load = useCallback(async () => { try { await social.syncInbox(); setConvs(await social.conversations()); } catch (e) { toast(errText(e)); setConvs([]); } }, [social, toast]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (openPeer) setPeer(openPeer); }, [openPeer]);
  useInterval(load, 5000);
  if (peer) {
    const conv = convs?.find((c) => c.peer.pubkey === peer);
    const author = conv?.peer ?? social.author(peer);
    return (
      <div className="fx-feed">
        <div className="fx-panel row" style={{ padding: 14 }}>
          <button className="fx-btn small ghost" onClick={() => setPeer(null)}>‹</button>
          <Avatar a={author} size={36} /><div><b>{nameOf(author)}</b><div className="fx-mono" style={{ fontSize: 11, color: 'var(--fx-faint)' }}>🔒 end-to-end encrypted · {fingerprint(peer)}</div></div>
        </div>
        <div className="fx-panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', minHeight: 300 }}>
          {(conv?.messages ?? []).map((m) => (
            <div key={m.id} className={`fx-bubble ${m.mine ? 'me' : 'them'}`}>
              {m.text}
              {m.images.length ? <div className="fx-imgs one">{m.images.map((im) => <Img key={im.blob} load={() => social.encryptedImage(im)} alt="Encrypted photo" />)}</div> : null}
              <div style={{ fontSize: 10.5, opacity: .65, marginTop: 2 }}>{ago(m.at)}</div>
            </div>
          ))}
          {!conv ? <div style={{ color: 'var(--fx-faint)', margin: 'auto' }}>Say hello. Only the two of you can read this.</div> : null}
        </div>
        <Composer compact placeholder="Encrypted message" onSend={async (t, p) => { try { await social.sendMessage(peer, t, p); await load(); } catch (e) { toast(errText(e)); throw e; } }} />
      </div>
    );
  }
  return (
    <div className="fx-feed">
      {convs === null ? <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>Decrypting your inbox…</div>
        : convs.length === 0 ? <div className="fx-panel" style={{ padding: 28, textAlign: 'center', color: 'var(--fx-muted)' }}>No messages yet. Open someone’s profile and press Message.</div>
          : convs.map((c) => (
            <button key={c.peer.pubkey} className="fx-panel row" style={{ padding: 14, border: '1px solid var(--fx-line)', color: 'var(--fx-text)', cursor: 'pointer', textAlign: 'left', flexWrap: 'nowrap' }} onClick={() => setPeer(c.peer.pubkey)}>
              <Avatar a={c.peer} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{nameOf(c.peer)}</b> <span style={{ color: 'var(--fx-faint)', fontSize: 12 }}>· {ago(c.lastAt)}</span>
                <div style={{ color: 'var(--fx-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.messages[c.messages.length - 1].text || '🖼 Photo'}</div>
              </div>
            </button>
          ))}
    </div>
  );
}

// ---------------------------------------------------------------- groups

function Groups({ social, toast }: { social: SocialClient; toast: (s: string) => void }) {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [open, setOpen] = useState<Group | null>(null);
  const [msgs, setMsgs] = useState<GroupChatMessage[]>([]);
  const [creating, setCreating] = useState(false);
  const load = useCallback(async () => { try { await social.syncInbox(); setGroups(await social.groups()); } catch (e) { toast(errText(e)); setGroups([]); } }, [social, toast]);
  useEffect(() => { void load(); }, [load]);
  const loadMsgs = useCallback(async () => { if (open) try { setMsgs(await social.groupMessages(open)); } catch { /* keep */ } }, [social, open]);
  useEffect(() => { void loadMsgs(); }, [loadMsgs]);
  useInterval(() => { void (open ? loadMsgs() : load()); }, 5000);
  if (open) {
    return (
      <div className="fx-feed">
        <div className="fx-panel row" style={{ padding: 14 }}>
          <button className="fx-btn small ghost" onClick={() => { setOpen(null); setMsgs([]); }}>‹</button>
          <div><b>◈ {open.invite.name}</b><div className="fx-mono" style={{ fontSize: 11, color: 'var(--fx-faint)' }}>{open.invite.members.length} members · end-to-end encrypted</div></div>
        </div>
        <div className="fx-panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', minHeight: 300 }}>
          {msgs.map((m) => (
            <div key={m.id} className={`fx-bubble ${m.mine ? 'me' : 'them'}`}>
              {!m.mine ? <div style={{ fontSize: 11.5, color: 'var(--fx-cyan)', fontWeight: 700 }}>{nameOf(m.from)}</div> : null}
              {m.text ?? '🔒 sent with a key you don’t hold'}
              {m.images.length ? <div className="fx-imgs one">{m.images.map((im) => <Img key={im.blob} load={() => social.encryptedImage(im)} alt="Encrypted photo" />)}</div> : null}
              <div style={{ fontSize: 10.5, opacity: .65, marginTop: 2 }}>{ago(m.at)}</div>
            </div>
          ))}
          {!msgs.length ? <div style={{ color: 'var(--fx-faint)', margin: 'auto' }}>No messages yet.</div> : null}
        </div>
        <Composer compact placeholder="Encrypted group message" onSend={async (t, p) => { try { await social.sendToGroup(open, t, p); await loadMsgs(); } catch (e) { toast(errText(e)); throw e; } }} />
      </div>
    );
  }
  return (
    <div className="fx-feed">
      <button className="fx-btn" style={{ justifyContent: 'center' }} onClick={() => setCreating(true)}>+ New encrypted group</button>
      {groups === null ? <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>Reading group keys from your inbox…</div>
        : groups.length === 0 ? <div className="fx-panel" style={{ padding: 28, textAlign: 'center', color: 'var(--fx-muted)' }}>No groups yet. Relays carry group messages they can’t read.</div>
          : groups.map((g) => (
            <button key={g.invite.group} className="fx-panel" style={{ padding: 16, textAlign: 'left', color: 'var(--fx-text)', border: '1px solid var(--fx-line)', cursor: 'pointer' }} onClick={() => setOpen(g)}>
              <b>◈ {g.invite.name}</b><div style={{ color: 'var(--fx-faint)', fontSize: 13 }}>{g.invite.members.length} members{g.creator === social.me ? ' · you made it' : ''}</div>
            </button>
          ))}
      {creating ? <NewGroup social={social} onClose={() => setCreating(false)} onCreated={(g) => { setCreating(false); setOpen(g); void load(); }} toast={toast} /> : null}
    </div>
  );
}

function NewGroup({ social, onClose, onCreated, toast }: { social: SocialClient; onClose: () => void; onCreated: (g: Group) => void; toast: (s: string) => void }) {
  const [name, setName] = useState('');
  const [people, setPeople] = useState<Author[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  useEffect(() => { void (async () => { const k = await social.myFollowing().catch(() => []); await social.loadProfiles(k); setPeople(k.map((x) => social.author(x))); })(); }, [social]);
  return (
    <Modal title="New encrypted group" onClose={onClose}>
      <label>Name</label><input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
      <label>Members (people you follow, or search)</label>
      <form onSubmit={async (e) => { e.preventDefault(); if (q.trim()) try { setPeople(await social.searchPeople(q)); } catch (x) { toast(errText(x)); } }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, press Enter" />
      </form>
      <div style={{ maxHeight: 220, overflow: 'auto', marginTop: 8 }}>
        {people.map((p) => (
          <label key={p.pubkey} className="row" style={{ cursor: 'pointer', color: 'var(--fx-text)', margin: '6px 0' }}>
            <input type="checkbox" checked={picked.has(p.pubkey)} style={{ width: 'auto' }}
              onChange={() => setPicked((s) => { const n = new Set(s); if (n.has(p.pubkey)) n.delete(p.pubkey); else n.add(p.pubkey); return n; })} />
            <Avatar a={p} size={28} /> {nameOf(p)} <span className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 11 }}>{fingerprint(p.pubkey)}</span>
          </label>
        ))}
      </div>
      <p style={{ color: 'var(--fx-faint)', fontSize: 12 }}>The key goes to each member inside an encrypted message. Relays see that a group exists and who posts, not what is said.</p>
      <button className="fx-btn" disabled={!name.trim() || !picked.size} onClick={async () => { try { onCreated(await social.createGroup(name, [...picked])); } catch (e) { toast(errText(e)); } }}>Create with {picked.size}</button>
    </Modal>
  );
}

// ---------------------------------------------------------------- relays & keys

function Relays({ social, id, onForget, toast }: { social: SocialClient; id: CommunityIdentity; onForget: () => void; toast: (s: string) => void }) {
  const [infos, setInfos] = useState<Record<string, RelayInfo | 'down'>>({});
  const [extra, setExtra] = useState<string[]>(loadRelays());
  const [url, setUrl] = useState('');
  const [pass, setPass] = useState('');
  useEffect(() => { for (const u of relayUrls()) void social.pool.info(u).then((i) => setInfos((x) => ({ ...x, [u]: i })), () => setInfos((x) => ({ ...x, [u]: 'down' }))); }, [social, extra]);
  return (
    <div className="fx-feed">
      <div className="fx-panel" style={{ padding: 20 }}>
        <div className="fx-kicker">Your relays</div>
        <p style={{ color: 'var(--fx-muted)', fontSize: 14 }}>Every post goes to all of these and the app merges what they return. If one goes down or drops you, the others still carry you.</p>
        {relayUrls().map((u) => {
          const i = infos[u];
          return (
            <div key={u} className="row" style={{ padding: '10px 0', borderBottom: '1px dashed var(--fx-line)', flexWrap: 'nowrap' }}>
              <span className={`fx-dot ${i === 'down' ? 'off' : ''}`} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="fx-mono" style={{ fontSize: 13 }}>{u.replace(/^https?:\/\//, '')}</div>
                <div style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{!i ? 'checking…' : i === 'down' ? 'not reachable' : `${i.name} · ${i.peers.length} peer${i.peers.length === 1 ? "" : "s"} · PoW ${i.pow_bits} bits · ${i.follows_network_moderation ? 'network moderation' : 'own moderation'}`}</div>
              </div>
              {u === COORDINATOR ? <span className="fx-tag built">HOME</span> : <button className="fx-btn small ghost" onClick={() => { const n = extra.filter((x) => x !== u); saveRelays(n); setExtra(n); }}>Remove</button>}
            </div>
          );
        })}
        <form className="row" style={{ marginTop: 14, flexWrap: 'nowrap' }} onSubmit={async (e) => {
          e.preventDefault();
          const n = normaliseRelay(url);
          if (!n) { toast('Use an https:// relay address'); return; }
          try { const i = await social.pool.info(n); const next = [...new Set([...extra, n])]; saveRelays(next); setExtra(next); setUrl(''); toast(`Added ${i.name}`); } catch (x) { toast(`Not a reachable relay: ${errText(x)}`); }
        }}>
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://relay.example.org" />
          <button className="fx-btn small" type="submit">Add</button>
        </form>
      </div>
      <div className="fx-panel" style={{ padding: 20 }}>
        <div className="fx-kicker">Your key</div>
        <p style={{ color: 'var(--fx-muted)', fontSize: 14 }}>Fingerprint <span className="fx-mono" style={{ color: 'var(--fx-text)' }}>{fingerprint(id.pubkey)}</span>. It lives only in this browser. Download an encrypted backup to keep it safe or to use it on your phone.</p>
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder="Backup passphrase (12+ characters)" />
          <button className="fx-btn small" disabled={pass.length < 12} onClick={async () => {
            try {
              const b = await exportBackup(id, pass);
              const a = document.createElement('a');
              a.href = URL.createObjectURL(new Blob([b], { type: 'application/json' }));
              a.download = `collective-key-${fingerprint(id.pubkey)}.json`;
              a.click();
              setPass(''); toast('Encrypted backup downloaded');
            } catch (e) { toast(errText(e)); }
          }}>Download</button>
        </div>
        <button className="fx-btn small ghost" style={{ marginTop: 14, color: 'var(--fx-red)' }} onClick={() => {
          if (confirm('Remove this key from this browser? Without a backup you lose this identity and your messages.')) onForget();
        }}>Sign out of this browser</button>
      </div>
    </div>
  );
}

function Onboard({ onReady }: { onReady: (id: CommunityIdentity, name?: string) => void }) {
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'new' | 'import'>('new');
  const [file, setFile] = useState('');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div style={{ maxWidth: 520, margin: '60px auto', padding: 20 }}>
      <div className="fx-panel fx-edge" style={{ padding: 30 }}>
        <div className="fx-kicker">◈ Enter the network</div>
        <h1 style={{ fontSize: 38, letterSpacing: '-.03em', margin: '12px 0' }}>Your key is <span className="fx-grad">your account.</span></h1>
        <p style={{ color: 'var(--fx-muted)' }}>No email, no phone number. A key is created in this browser and signs everything you post. It never leaves this device unless you download an encrypted backup.</p>
        <div className="row" style={{ margin: '18px 0' }}>
          <button className={`fx-chip ${mode === 'new' ? 'on' : ''}`} onClick={() => setMode('new')}>Create a key</button>
          <button className={`fx-chip ${mode === 'import' ? 'on' : ''}`} onClick={() => setMode('import')}>I have a backup</button>
        </div>
        {err ? <div style={{ color: 'var(--fx-red)', marginBottom: 10 }}>{err}</div> : null}
        {mode === 'new' ? <>
          <label>Display name</label>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="What should people call you?" />
          <button className="fx-btn" style={{ marginTop: 18, width: '100%', justifyContent: 'center' }} disabled={!name.trim() || busy}
            onClick={() => { setBusy(true); onReady(createIdentity(), name.trim()); }}>{busy ? 'Generating key…' : 'Generate my key →'}</button>
        </> : <>
          <label>Backup file</label>
          <input type="file" accept="application/json,.json" onChange={async (e) => setFile(await e.target.files?.[0]?.text() ?? '')} />
          <label>Passphrase</label>
          <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} />
          <button className="fx-btn" style={{ marginTop: 18, width: '100%', justifyContent: 'center' }} disabled={!file || !pass || busy} onClick={async () => {
            setBusy(true); setErr(null);
            try { onReady(await importBackup(file, pass)); } catch (x) { setErr(errText(x)); setBusy(false); }
          }}>{busy ? 'Decrypting…' : 'Restore my key'}</button>
        </>}
        <p style={{ color: 'var(--fx-faint)', fontSize: 12, marginTop: 18 }}>Anyone with access to this browser profile can use the key. On a shared computer, download a backup and sign out when you’re done.</p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- page

export default function CommunityPage() {
  const [id, setId] = useState<CommunityIdentity | null | undefined>(undefined);
  const [tab, setTab] = useState<Tab>('home');
  const [tag, setTag] = useState<string | null>(null);
  const [person, setPerson] = useState<string | null>(null);
  const [dmPeer, setDmPeer] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [trending, setTrending] = useState<{ tag: string; posts: number }[]>([]);
  useEffect(() => { setId(loadIdentity()); }, []);
  const social = useMemo(() => (id ? makeClient(id) : null), [id]);
  const toast = useCallback((s: string) => { setToastMsg(s); setTimeout(() => setToastMsg((m) => (m === s ? null : m)), 3500); }, []);
  useEffect(() => { if (social) void social.trending().then(setTrending).catch(() => {}); }, [social]);
  const go = (t: Tab) => { setTab(t); setPerson(null); if (t !== 'messages') setDmPeer(null); window.scrollTo({ top: 0 }); };
  const openPerson = (k: string) => { setPerson(k); setTab('profile'); window.scrollTo({ top: 0 }); };
  const openTag = (t: string) => { setTag(t); setTab('explore'); setPerson(null); };
  const message = (k: string) => { setDmPeer(k); setTab('messages'); setPerson(null); };

  if (id === undefined) return <div className="fx"><Mesh /></div>;
  return (
    <div className="fx">
      <Mesh />
      <Nav app />
      <div className="fx-layer">
        {!id || !social ? <Onboard onReady={async (nid, name) => {
          if (name) {
            try { await makeClient(nid).setProfile(name, ''); } catch (e) { toast(`Key created; profile not published yet: ${errText(e)}`); }
          }
          setId(nid);
        }} /> : (
          <div className="fx-app">
            <aside className="fx-side">
              {TABS.map((t) => (
                <button key={t.k} className={`${tab === t.k && (t.k !== 'profile' || !person || person === social.me) ? 'on' : ''} ${t.sm ? 'hide-sm' : ''}`}
                  onClick={() => (t.k === 'profile' ? openPerson(social.me) : go(t.k))}>
                  <span style={{ fontSize: 18, width: 22, textAlign: 'center' }}>{t.ico}</span>{t.label}
                </button>
              ))}
            </aside>
            <main style={{ padding: 0, minWidth: 0 }}>
              {tab === 'home' ? <Feed social={social} load={() => social.home()} onPerson={openPerson} onTag={openTag} toast={toast}
                top={<Stories social={social} toast={toast} />} empty="Your timeline is quiet. Follow people from Explore or Discover, or post something." />
                : tab === 'explore' ? <Explore social={social} onPerson={openPerson} tag={tag} setTag={setTag} toast={toast} />
                  : tab === 'discover' ? <DiscoverView social={social} onMessage={message} toast={toast} />
                    : tab === 'messages' ? <Messages social={social} openPeer={dmPeer} toast={toast} />
                      : tab === 'groups' ? <Groups social={social} toast={toast} />
                        : tab === 'profile' ? <Profile key={person ?? social.me} social={social} pubkey={person ?? social.me} onTag={openTag} onMessage={message} toast={toast} onPerson={openPerson} />
                          : <Relays social={social} id={id} toast={toast} onForget={() => { forgetIdentity(); setId(null); }} />}
            </main>
            <aside className="fx-right" style={{ display: 'flex', flexDirection: 'column', gap: 14, position: 'sticky', top: 86, alignSelf: 'start' }}>
              <div className="fx-panel fx-edge" style={{ padding: 18 }}>
                <div className="fx-kicker">Signed in as a key</div>
                <div style={{ fontSize: 20, fontWeight: 800, marginTop: 8 }}>{nameOf(social.author(social.me))}</div>
                <div className="fx-mono" style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{fingerprint(social.me)}</div>
                <div style={{ color: 'var(--fx-muted)', fontSize: 13, marginTop: 10 }}>⌬ {relayUrls().length} relay{relayUrls().length === 1 ? '' : 's'} · 🔒 E2E messages</div>
              </div>
              <div className="fx-panel" style={{ padding: 18 }}>
                <div className="fx-kicker" style={{ marginBottom: 10 }}>Trending</div>
                {trending.length ? trending.slice(0, 8).map((t) => (
                  <button key={t.tag} onClick={() => openTag(t.tag)} style={{ display: 'flex', justifyContent: 'space-between', width: '100%', background: 'none', border: 0, color: 'var(--fx-text)', padding: '6px 0', cursor: 'pointer', fontSize: 14 }}>
                    <span>#{t.tag}</span><span style={{ color: 'var(--fx-faint)' }}>{t.posts}</span>
                  </button>
                )) : <span style={{ color: 'var(--fx-faint)', fontSize: 13 }}>Nothing trending yet.</span>}
              </div>
              <div style={{ color: 'var(--fx-faint)', fontSize: 12, padding: '0 6px' }}>Every post you see was signature-checked in this browser. Open source · MIT</div>
            </aside>
          </div>
        )}
      </div>
      {toastMsg ? <div className="fx-panel fx-edge fx-toast" role="status">{toastMsg}</div> : null}
    </div>
  );
}
