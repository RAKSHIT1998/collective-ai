'use client';
// The web community: the same protocol and client code as the phone app,
// in the browser. Feed with stories, explore, market, wallet, Discover,
// encrypted messages and groups, profiles and settings. Everything shown is
// signature-checked here before it is displayed.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { CommunityIdentity, Discover } from '@core/community';
import { fingerprint, parsePost } from '@core/community';
import { accountOf, changePassword, claimAccount, handleProblem, newRecovery, normaliseHandle, passwordProblem } from '@core/account';
import type { RelayInfo } from '@core/relays';
import type { Author, Conversation, Device, DiscoverCard, FeedItem, Group, GroupChatMessage, SocialClient, Stats, StoryGroup } from '@core/socialClient';
import { SocialClient as SC } from '@core/socialClient';
import {
  exportBackup, forgetIdentity, loadHandle, loadIdentity, loadRelays, makeClient, normaliseRelay, random, relayUrls, restoreOwnEvents, saveHandle, saveRelays,
} from '@/lib/community';
import { COORDINATOR } from '@/lib/api';
import { REPO, GlobeHero } from '@/lib/fx';
import { captureInvite, inviteUrl, postUrl, profileUrl, shareLink } from '@/lib/share';
import { AuthCard, RecoveryCode, Wordmark } from '@/lib/auth';
import { Icon, IconName } from '@/lib/icons';
import { ThemeSwitch, useTheme } from '@/lib/theme';
import { Avatar, Img, Modal, RichText, ago, errText, nameOf, toJpeg, useInterval } from '@/lib/communityUi';
import { AiButton } from '@/lib/ai/AiTools';
import { EditInterests, MarketView, PayRequest, WalletView } from '@/lib/communityViews';
import { PredictView } from '@/lib/predictViews';
import { SwapView } from '@/lib/swapView';
import { CryptoView } from '@/lib/cryptoView';
import { EarnView } from '@/lib/earnView';
import { BasePayModal, BaseReceiveCard } from '@/lib/basePayView';
import { baseAddress } from '@core/basePay';

type Tab = 'home' | 'explore' | 'predict' | 'spaces' | 'market' | 'wallet' | 'swap' | 'earn' | 'crypto' | 'discover' | 'messages' | 'groups' | 'profile' | 'settings';
const NAV: { k: Tab | 'create'; ico: IconName; label: string }[] = [
  { k: 'home', ico: 'home', label: 'Home' }, { k: 'explore', ico: 'search', label: 'Explore' }, { k: 'predict', ico: 'chart', label: 'Predict' }, { k: 'crypto', ico: 'trend', label: 'Crypto' },
  { k: 'spaces', ico: 'hash', label: 'Spaces' }, { k: 'market', ico: 'bag', label: 'Market' },
  { k: 'wallet', ico: 'wallet', label: 'Wallet' }, { k: 'swap', ico: 'swap', label: 'Swap' }, { k: 'earn', ico: 'drop', label: 'Earn' }, { k: 'discover', ico: 'flame', label: 'Discover' }, { k: 'messages', ico: 'send', label: 'Messages' },
  { k: 'groups', ico: 'users', label: 'Groups' }, { k: 'create', ico: 'plus', label: 'Create' }, { k: 'profile', ico: 'user', label: 'Profile' },
];

/** Opens the Create dialog (optionally as a reply) and tells feeds to refresh after a post. */
const CreateCtx = createContext<{ open: (reply?: { id: string; name: string; text?: string }) => void; version: number }>({ open: () => {}, version: 0 });

// ---------------------------------------------------------------- composer & posts

function Composer({ placeholder, onSend, maxPhotos = 4, compact, initial = '' }: {
  placeholder: string; onSend: (text: string, photos: Uint8Array[]) => Promise<void>; maxPhotos?: number; compact?: boolean; initial?: string;
}) {
  const [text, setText] = useState(initial);
  const [photos, setPhotos] = useState<{ bytes: Uint8Array; url: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const send = async () => {
    if (busy || (!text.trim() && !photos.length)) return;
    setBusy(true);
    try {
      await onSend(text, photos.map((p) => p.bytes));
      setText(''); setPhotos([]);
    } catch { /* caller reported */ } finally { setBusy(false); }
  };
  return (
    <div className={compact ? 'row' : ''} style={compact ? { flexWrap: 'nowrap', gap: 8, borderTop: '1px solid var(--fx-line)', paddingTop: 10 } : undefined}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} rows={compact ? 1 : 5} maxLength={3600}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || compact) && !e.shiftKey) { e.preventDefault(); void send(); } }}
        style={compact ? { resize: 'none', borderRadius: 22, padding: '10px 16px' } : { resize: 'vertical', border: 0, background: 'transparent', padding: 2, fontSize: 16 }} aria-label={placeholder} />
      {photos.length ? (
        <div className="row" style={{ gap: 8, margin: '8px 0' }}>
          {photos.map((p, i) => (
            <button key={p.url} onClick={() => setPhotos((x) => x.filter((_, j) => j !== i))} style={{ padding: 0, border: 0, background: 'none', cursor: 'pointer' }} aria-label="Remove photo">
              <img src={p.url} alt="" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 6 }} />
            </button>
          ))}
        </div>
      ) : null}
      <div className="row" style={{ justifyContent: 'space-between', marginTop: compact ? 0 : 10, flexWrap: 'nowrap' }}>
        <input ref={file} type="file" accept="image/*" multiple hidden onChange={async (e) => {
          const fs = [...(e.target.files ?? [])].slice(0, maxPhotos - photos.length);
          e.target.value = '';
          try {
            const got = await Promise.all(fs.map(async (f) => { const bytes = await toJpeg(f); return { bytes, url: URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' })) }; }));
            setPhotos((p) => [...p, ...got].slice(0, maxPhotos));
          } catch (x) { alert(errText(x)); }
        }} />
        <button className="ig-icon" onClick={() => file.current?.click()} disabled={photos.length >= maxPhotos} aria-label="Add photos"><Icon name="image" /></button>
        <button className={compact ? 'ig-link inline' : 'fx-btn small'} onClick={send} disabled={busy || (!text.trim() && !photos.length)}>{busy ? 'Sending…' : compact ? 'Send' : 'Share'}</button>
      </div>
    </div>
  );
}

/** The YouTube video a post links to, if any (watch, shorts or youtu.be links). */
function youtubeId(text: string): string | null {
  const m = text.match(/https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^\s]*&)?v=|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

/**
 * A video post: the thumbnail the author attached, with a play button.
 * Nothing loads from YouTube until the person presses play; then the
 * privacy-enhanced player (youtube-nocookie.com) is embedded.
 */
function VideoCard({ id, thumb, social, title }: { id: string; thumb?: string; social: SocialClient; title: string }) {
  const [play, setPlay] = useState(false);
  if (play) {
    return (
      <div className="ig-video">
        <iframe src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0`} title={title} allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen referrerPolicy="strict-origin-when-cross-origin" />
      </div>
    );
  }
  return (
    <button className="ig-video" onClick={() => setPlay(true)} aria-label={`Play video: ${title}`}>
      {thumb ? <Img load={() => social.image(thumb)} alt="" /> : <div className="ig-video-blank" />}
      <span className="play" aria-hidden>▶</span>
      <span className="src">Plays from YouTube</span>
    </button>
  );
}

/** Shares a public link to a post (the phone's share sheet, or the clipboard). */
async function sharePost(id: string, text: string, toast: (s: string) => void) {
  const msg = await shareLink(postUrl(id), text.split('\n')[0].slice(0, 80) || 'A post on Collective');
  if (msg) toast(msg);
}

function PostCard({ item, stats, social, onPerson, onTag, onChanged, toast }: {
  item: FeedItem; stats?: Stats; social: SocialClient; onPerson: (k: string) => void; onTag: (t: string) => void;
  onChanged: () => void; toast: (s: string) => void;
}) {
  const create = useContext(CreateCtx);
  const shown = item.original ?? item;
  const body = parsePost(shown.event.content);
  const hearts = stats ? Object.values(stats.reactions).reduce((a, b) => a + b, 0) : 0;
  const [slide, setSlide] = useState(0);
  const act = async (f: () => Promise<unknown>, msg?: string) => {
    try { await f(); if (msg) toast(msg); onChanged(); } catch (e) { toast(errText(e)); }
  };
  const like = () => act(() => (stats?.my_reaction ? social.remove(stats.my_reaction) : social.like(shown.event.id)));
  const name = nameOf(shown.author);
  const reply = () => create.open({ id: shown.event.id, name });
  const yt = youtubeId(body.text);
  return (
    <article className="ig-post">
      {item.original ? <div className="ig-repost"><Icon name="repost" size={14} /> {nameOf(item.author)} reposted{item.event.content ? ` · “${item.event.content}”` : ''}</div> : null}
      <div className="ig-head">
        <button onClick={() => onPerson(shown.author.pubkey)} style={{ border: 0, background: 'none', padding: 0, cursor: 'pointer' }} aria-label={`Open ${name}`}>
          <Avatar a={shown.author} size={32} />
        </button>
        <div className="who">
          <b onClick={() => onPerson(shown.author.pubkey)} title={shown.author.profile?.bot ? 'Automated account: posts headlines from public feeds' : undefined}>{name}</b>
                    <span> · {ago(shown.event.created_at)}{shown.event.reply_to ? ' · reply' : ''}</span>
        </div>
        {item.mine && !item.original ? <button className="ig-icon" aria-label="Delete post" onClick={() => { if (confirm('Delete this post from every relay that receives the deletion?')) void act(() => social.remove(item.event.id), 'Deleted'); }}><Icon name="trash" size={20} /></button> : null}
      </div>
      {!body.images.length && !yt && body.text ? <div className="ig-text"><RichText text={body.text} onTag={onTag} /></div> : null}
      {yt ? <VideoCard id={yt} thumb={body.images[0]} social={social} title={body.text.split('\n')[0]} /> : body.images.length ? (
        <>
          <div className="ig-media" onDoubleClick={() => { if (!stats?.my_reaction) void like(); }}
            onScroll={(e) => setSlide(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))}>
            {body.images.map((h) => <div key={h}><Img load={() => social.image(h)} alt="Photo" /></div>)}
          </div>
          {body.images.length > 1 ? <div className="ig-count">{slide + 1} / {body.images.length}</div> : null}
        </>
      ) : null}
      <div className="ig-acts">
        <button className={`ig-icon ${stats?.my_reaction ? 'on' : ''}`} onClick={like} aria-label={stats?.my_reaction ? 'Unlike' : 'Like'}><Icon name="heart" fill={!!stats?.my_reaction} /></button>
        <button className="ig-icon" onClick={reply} aria-label="Reply"><Icon name="comment" /></button>
        <button className={`ig-icon ${stats?.my_repost ? 'rp' : ''}`} aria-label={stats?.my_repost ? 'Undo repost' : 'Repost'}
          onClick={() => act(() => (stats?.my_repost ? social.remove(stats.my_repost) : social.repost(shown.event.id)), stats?.my_repost ? 'Repost removed' : 'Reposted to your followers')}><Icon name="repost" /></button>
        {stats?.reposts ? <span style={{ color: 'var(--fx-faint)', fontSize: 13 }}>{stats.reposts}</span> : null}
        <span style={{ marginLeft: 'auto' }} />
        <AiButton text={body.text} onReply={(t) => create.open({ id: shown.event.id, name, text: t })} />
        <button className="ig-icon" aria-label="Share" onClick={() => void sharePost(shown.event.id, body.text, toast)}><Icon name="share" /></button>
      </div>
      <div className="ig-likes">{hearts === 1 ? '1 like' : `${hearts} likes`}</div>
      {(body.images.length || yt) && body.text ? <div className="ig-cap"><b onClick={() => onPerson(shown.author.pubkey)} title={shown.author.profile?.bot ? 'Automated account: posts headlines from public feeds' : undefined}>{name}</b><RichText text={body.text} onTag={onTag} /></div> : null}
      {stats?.replies ? <button className="ig-more" onClick={reply}>{stats.replies === 1 ? 'View 1 reply' : `View all ${stats.replies} replies`}</button> : null}
    </article>
  );
}

function Feed({ social, load, onPerson, onTag, top, empty, toast }: {
  social: SocialClient; load: () => Promise<FeedItem[]>; onPerson: (k: string) => void; onTag: (t: string) => void;
  top?: React.ReactNode; empty: string; toast: (s: string) => void; composer?: boolean;
}) {
  const { version } = useContext(CreateCtx);
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [stats, setStats] = useState<Map<string, Stats>>(new Map());
  const [err, setErr] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      const got = await load();
      setItems(got);
      setStats(await social.stats([...new Set(got.map((i) => (i.original ?? i).event.id))]));
      setErr(null);
    } catch (e) { setErr(errText(e)); }
  }, [load, social]);
  useEffect(() => { void refresh(); }, [refresh, version]);
  useInterval(refresh, 10000);
  return (
    <div className="fx-feed">
      {top}
      {err ? <div className="ig-empty" style={{ color: '#ed4956' }}>{err}</div> : null}
      {items === null ? <div className="ig-empty">Loading from relays…</div>
        : items.length === 0 ? <div className="ig-empty">{empty}</div>
          : items.map((i) => (
            <PostCard key={i.event.id} item={i} stats={stats.get((i.original ?? i).event.id)} social={social} onPerson={onPerson} onTag={onTag} onChanged={refresh} toast={toast} />
          ))}
    </div>
  );
}

// ---------------------------------------------------------------- spaces

/** Open topic spaces: anyone starts one by posting in it; nobody owns it. */
function Spaces({ social, onPerson, onTag, toast }: { social: SocialClient; onPerson: (k: string) => void; onTag: (t: string) => void; toast: (s: string) => void }) {
  const [list, setList] = useState<{ name: string; posts: number; last: number }[] | null>(null);
  const [space, setSpace] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [v, setV] = useState(0);
  const loadList = useCallback(async () => { try { setList(await social.spaces()); } catch (e) { toast(errText(e)); setList((l) => l ?? []); } }, [social, toast]);
  useEffect(() => { void loadList(); }, [loadList]);
  const load = useCallback(() => social.spacePosts(space ?? 'general'), [social, space, v]);
  const clean = name.trim().toLowerCase().replace(/^[#/]+/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 32);
  if (!space) {
    return (
      <div className="fx-feed">
        <div className="fx-panel fx-edge" style={{ padding: 18 }}>
          <div className="fx-kicker">Spaces</div>
          <div style={{ fontSize: 22, fontWeight: 800, marginTop: 6 }}>Open rooms for any topic</div>
          <p style={{ color: 'var(--fx-muted)', fontSize: 14 }}>A space is just a name. Anyone can start one by posting in it, every relay carries it, and nobody owns it or can shut it down.</p>
          <form className="row" style={{ gap: 8, flexWrap: 'nowrap' }} onSubmit={(e) => { e.preventDefault(); if (clean) setSpace(clean); }}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Find or start a space, e.g. cricket" aria-label="Space name" maxLength={40} />
            <button className="fx-btn small" disabled={!clean}>Open</button>
          </form>
        </div>
        {list === null ? <div className="ig-empty">Loading spaces from relays…</div> : (
          <div className="sp-grid">
            {list.map((c) => (
              <button key={c.name} className="fx-panel sp-card" onClick={() => setSpace(c.name)}>
                <b>/{c.name}</b>
                <span>{c.posts ? `${c.posts} post${c.posts === 1 ? '' : 's'} this month` : 'quiet: be the first'}{c.last ? ` · ${ago(c.last)}` : ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }
  return (
    <Feed social={social} load={load} onPerson={onPerson} onTag={onTag} toast={toast} empty={`Nothing in /${space} yet. Say something!`}
      top={(
        <div className="fx-panel" style={{ padding: 14 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <button className="ig-link inline" onClick={() => { setSpace(null); void loadList(); }}>← All spaces</button>
            <b>/{space}</b>
          </div>
          <Composer compact placeholder={`Post in /${space}…`} onSend={async (t, p) => {
            try { await social.postToSpace(space, t, p); toast(`Posted in /${space}`); setV((x) => x + 1); } catch (e) { toast(errText(e)); throw e; }
          }} />
        </div>
      )} />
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
  const me = social.author(social.me);
  return (
    <div className="fx-stories">
      <button className="fx-story" onClick={() => setAdding(true)} aria-label="Add a story">
        <div style={{ position: 'relative' }}>
          <div style={{ padding: 3 }}><Avatar a={me} size={56} /></div>
          <span style={{ position: 'absolute', right: 0, bottom: 0, width: 20, height: 20, borderRadius: '50%', background: 'var(--ig-blue)', color: '#fff', border: '2px solid #000', display: 'grid', placeItems: 'center', fontSize: 14, fontWeight: 700, lineHeight: 1 }}>+</span>
        </div>
        Your story
      </button>
      {groups.filter((g) => g.author.pubkey !== social.me || g.stories.length).map((g) => (
        <button key={g.author.pubkey} className="fx-story" onClick={() => setOpen({ g, i: 0 })}>
          <div className="ring"><div style={{ borderRadius: '50%' }}><Avatar a={g.author} size={56} /></div></div>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%', color: 'var(--fx-text)' }}>{g.author.pubkey === social.me ? 'You' : nameOf(g.author)}</span>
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

function HomeFeed({ social, onPerson, onTag, toast }: { social: SocialClient; onPerson: (k: string) => void; onTag: (t: string) => void; toast: (s: string) => void }) {
  const [which, setWhich] = useState<'foryou' | 'following'>('foryou');
  const top = (
    <>
      <Stories social={social} toast={toast} />
      <div className="ig-feedtabs" role="tablist">
        <button role="tab" aria-selected={which === 'foryou'} className={which === 'foryou' ? 'on' : ''} onClick={() => setWhich('foryou')}>For you</button>
        <button role="tab" aria-selected={which === 'following'} className={which === 'following' ? 'on' : ''} onClick={() => setWhich('following')}>Following</button>
      </div>
    </>
  );
  return which === 'foryou'
    ? <Feed key="foryou" social={social} load={() => social.forYou()} onPerson={onPerson} onTag={onTag} toast={toast} top={top} empty="Nothing for your interests yet. Add interests on your profile, or share something." />
    : <Feed key="following" social={social} load={() => social.home()} onPerson={onPerson} onTag={onTag} toast={toast} top={top} empty="Your timeline is quiet. Follow people from Explore or Discover." />;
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

function Profile({ social, pubkey, onTag, onMessage, toast, onPerson, onPay, handle, onSettings }: {
  social: SocialClient; pubkey: string; onTag: (t: string) => void; onMessage: (k: string) => void; toast: (s: string) => void; onPerson: (k: string) => void;
  onPay: (p: PayRequest) => void; handle: string | null; onSettings: () => void;
}) {
  const [editInterests, setEditInterests] = useState(false);
  const me = pubkey === social.me;
  const [author, setAuthor] = useState<Author>({ pubkey, profile: null });
  const [counts, setCounts] = useState<{ following: number; followers: number } | null>(null);
  const [following, setFollowing] = useState(false);
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [username, setUsername] = useState<string | null>(me ? handle : null);
  const [view, setView] = useState<'grid' | 'posts'>('posts');
  const [edit, setEdit] = useState(false);
  const [tipping, setTipping] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // Each part loads on its own, so a slow or failing request (a relay waking
  // up, say) doesn't hold up the rest or leave the page on "Loading…".
  const load = useCallback(async () => {
    setLoadErr(null);
    await Promise.allSettled([
      social.loadProfiles([pubkey], true).then(() => setAuthor(social.author(pubkey))),
      social.followers(pubkey).then(setCounts),
      me ? null : social.myFollowing().then((f) => setFollowing(f.includes(pubkey))),
      me ? null : accountOf(social.pool, pubkey).then((a) => setUsername(a?.channel ?? null)),
      social.postsBy(pubkey).then(setItems, (e) => { setItems((cur) => cur ?? []); setLoadErr(errText(e)); }),
    ]);
  }, [social, pubkey, me]);
  useEffect(() => { void load(); }, [load]);
  const photos = (items ?? []).filter((i) => !i.original).flatMap((i) => parsePost(i.event.content).images);
  const p = author.profile;
  return (
    <div className="fx-feed">
      <div className="ig-prof">
        <div className="pfp"><div className="ring" style={{ padding: 3, borderRadius: '50%' }}><Avatar a={author} size={140} /></div></div>
        <div style={{ minWidth: 0 }}>
          <div className="top">
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{username ? username : nameOf(author)}</span>
            {p?.bot ? <span className="fx-bot">Automated</span> : null}
            {me ? <>
              <button className="ig-icon" style={{ marginLeft: 'auto' }} onClick={onSettings} aria-label="Settings"><Icon name="menu" /></button>
              <span style={{ flexBasis: '100%', height: 0 }} aria-hidden />
              <button className="fx-btn small ghost" onClick={() => setEdit(true)}>Edit profile</button>
              <button className="fx-btn small ghost" onClick={() => setEditInterests(true)}>Interests</button>
              {username ? <button className="fx-btn small" onClick={async () => { const m = await shareLink(inviteUrl(username), 'Join me on Collective'); if (m) toast(m === 'Link copied' ? 'Invite link copied: friends who join with it follow you' : m); }}>Invite friends</button> : null}
              <button className="ig-icon" onClick={async () => { const m = await shareLink(profileUrl(username ?? pubkey), `${nameOf(author)} on Collective`); if (m) toast(m); }} aria-label="Share profile"><Icon name="share" /></button>
            </> : <>
              <button className={`fx-btn small ${following ? 'ghost' : ''}`} onClick={async () => {
                try { await social.setFollowing(pubkey, !following); setFollowing(!following); toast(following ? 'Unfollowed' : 'Following: their posts are in your timeline'); setCounts(await social.followers(pubkey).catch(() => counts)); } catch (e) { toast(errText(e)); }
              }}>{following ? 'Following' : 'Follow'}</button>
              <button className="fx-btn small ghost" onClick={() => onMessage(pubkey)}>Message</button>
              {p?.wallet ? <button className="fx-btn small ghost" onClick={() => onPay({ to: p.wallet!, note: nameOf(author) })}>Pay</button> : null}
              {baseAddress(p?.wallet_base) ? <button className="fx-btn small ghost" data-test="tip-base" onClick={() => setTipping(true)}>Tip</button> : null}
              <button className="ig-icon" onClick={async () => { const m = await shareLink(profileUrl(username ?? pubkey), `${nameOf(author)} on Collective`); if (m) toast(m); }} aria-label="Share profile"><Icon name="share" /></button>
            </>}
          </div>
          <div className="counts">
            <span><b>{items?.length ?? '–'}</b> {items?.length === 1 ? 'post' : 'posts'}</span>
            <span><b>{counts?.followers ?? '–'}</b> {counts?.followers === 1 ? 'follower' : 'followers'}</span>
            <span><b>{counts?.following ?? '–'}</b> following</span>
          </div>
          <div className="name">{nameOf(author)}</div>
          {p?.about ? <p className="bio">{p.about}</p> : null}
          {p?.bot ? <p style={{ color: 'var(--fx-muted)', fontSize: 13, margin: '4px 0 0' }}>Automated account: posts come from a program, not a person.</p> : null}
          {p?.interests?.length ? <div className="row" style={{ gap: 6, marginTop: 8 }}>{p.interests.map((t) => <a key={t} href="#" onClick={(e) => { e.preventDefault(); onTag(t); }}>#{t}</a>)}</div> : null}
          {p?.discover ? <p style={{ color: 'var(--fx-muted)', fontSize: 13, margin: '6px 0 0' }}>On Discover for {p.discover.intent}{p.discover.area ? ` · ${p.discover.area}` : ''}</p> : null}
          <div className="fx-mono" style={{ color: 'var(--fx-faint)', marginTop: 8 }} title="Key fingerprint: names aren’t unique, keys are">🔑 {fingerprint(pubkey)}{p?.wallet ? ` · ◎ ${p.wallet.slice(0, 4)}…${p.wallet.slice(-4)}` : ''}</div>
        </div>
      </div>
      <div className="ig-ptabs">
        <button className={view === 'posts' ? 'on' : ''} onClick={() => setView('posts')}>Posts</button>
        <button className={view === 'grid' ? 'on' : ''} onClick={() => setView('grid')}>Photos</button>
      </div>
      {loadErr ? (
        <div className="ig-empty"><b>Couldn’t load posts</b>
          <div>The relays didn’t answer ({loadErr}). A relay that was asleep takes about a minute to wake up.</div>
          <div><button className="fx-btn small" style={{ marginTop: 14 }} onClick={() => { setItems(null); void load(); }}>Retry</button></div>
        </div>
      ) : items === null ? <div className="ig-empty">Loading…</div> : view === 'grid' ? (
        photos.length ? <div className="ig-grid">{photos.map((h) => <Img key={h} load={() => social.image(h)} alt="Photo" />)}</div>
          : <div className="ig-empty"><b>No photos yet</b>{me ? 'Share your first photo with Create.' : ''}</div>
      ) : items.length ? items.map((i) => (
        <PostCard key={i.event.id} item={i} social={social} onPerson={onPerson} onTag={onTag} onChanged={load} toast={toast} />
      )) : <div className="ig-empty"><b>No posts yet</b></div>}
      {editInterests ? <EditInterests social={social} onClose={() => { setEditInterests(false); void load(); }} toast={toast} /> : null}
      {edit ? <EditProfile social={social} onClose={() => { setEdit(false); void load(); }} toast={toast} /> : null}
      {tipping && p?.wallet_base ? <BasePayModal payee={p.wallet_base} payeeName={nameOf(author)} title={`Tip ${nameOf(author)}`} toast={toast} onClose={() => setTipping(false)} /> : null}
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
            <div key={m.id} className={`fx-bubble ${m.mine ? 'me' : 'them'}${m.locked ? ' locked' : ''}`}>
              {m.locked ? <i>🔒 Can’t be opened on this device: it was sent before this device was added, or the key has since been deleted.</i> : m.text}
              {m.images.length ? <div className="fx-imgs one">{m.images.map((im) => <Img key={im.blob} load={() => social.encryptedImage(im)} alt="Encrypted photo" />)}</div> : null}
              <div style={{ fontSize: 10.5, opacity: .65, marginTop: 2 }}>{ago(m.at)}{m.fs ? <span title="Forward secret"> · ⏳ forward secret</span> : <span title="End-to-end encrypted, not forward secret (the other side’s app has no message keys yet)"> · 🔒</span>}</div>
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
                <div style={{ color: 'var(--fx-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.messages[c.messages.length - 1].locked ? '🔒 Message this device can’t open' : c.messages[c.messages.length - 1].text || '🖼 Photo'}</div>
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

// ---------------------------------------------------------------- settings: account, relays, key

function AccountSettings({ social, id, handle, setHandle, toast }: {
  social: SocialClient; id: CommunityIdentity; handle: string | null; setHandle: (h: string) => void; toast: (s: string) => void;
}) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState<{ code: string; handle: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    void accountOf(social.pool, id.pubkey).then((e) => { if (e?.channel) setHandle(e.channel); }).catch(() => {}).finally(() => setChecked(true));
  }, [social, id, setHandle]);
  const run = async (f: () => Promise<void>) => { setBusy(true); try { await f(); } catch (e) { toast(errText(e)); } finally { setBusy(false); } };
  if (code) return <div className="ig-set" style={{ textAlign: 'center' }}><RecoveryCode code={code.code} handle={code.handle} onDone={() => setCode(null)} doneLabel="Done" /></div>;
  if (!handle) {
    const h = normaliseHandle(name);
    const prob = handleProblem(h) ?? passwordProblem(pw, h) ?? (pw !== pw2 ? 'The passwords don’t match.' : null);
    return (
      <div className="ig-set">
        <h3>Add a username and password</h3>
        <p>{checked ? 'This key has no username yet. Add one to log in from any device with a password; you’ll get a recovery code for when you forget it.' : 'Checking your relays…'}</p>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Username" autoCapitalize="none" />
        <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Password (10+ characters)" autoComplete="new-password" style={{ marginTop: 8 }} />
        <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder="Confirm password" autoComplete="new-password" style={{ marginTop: 8 }} />
        {name && prob ? <p style={{ marginTop: 8, color: 'var(--fx-faint)' }}>{prob}</p> : null}
        <button className="fx-btn" style={{ marginTop: 12 }} disabled={!!prob || busy} onClick={() => run(async () => {
          const c = await claimAccount(social.pool, id, h, pw, random); setHandle(h); setPw(''); setPw2(''); setCode({ code: c, handle: h });
        })}>{busy ? 'Encrypting…' : 'Add username'}</button>
      </div>
    );
  }
  const prob = passwordProblem(pw, handle) ?? (pw !== pw2 ? 'The passwords don’t match.' : null);
  return (
    <div className="ig-set">
      <h3>@{handle}</h3>
      <p>Your keys are stored on your relays encrypted with your password, and separately with your recovery code. Neither ever leaves this device.</p>
      <div style={{ fontWeight: 600, margin: '14px 0 6px' }}>Change password</div>
      <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="New password" autoComplete="new-password" />
      <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder="Confirm new password" autoComplete="new-password" style={{ marginTop: 8 }} />
      {pw && prob ? <p style={{ marginTop: 8, color: 'var(--fx-faint)' }}>{prob}</p> : null}
      <button className="fx-btn small" style={{ marginTop: 10 }} disabled={!!prob || busy} onClick={() => run(async () => { await changePassword(social.pool, id, pw, random); setPw(''); setPw2(''); toast('Password changed'); })}>Change password</button>
      <p style={{ marginTop: 10, fontSize: 12.5, color: 'var(--fx-faint)' }}>If your old password leaked, changing it isn’t enough: someone may have saved the old encrypted copy. Start a new account in that case.</p>
      <div style={{ fontWeight: 600, margin: '18px 0 6px' }}>Recovery code</div>
      <p>Lost your recovery code? Make a new one. The old one stops working on relays that receive the update.</p>
      <button className="fx-btn small ghost" disabled={busy} onClick={() => run(async () => { setCode({ code: await newRecovery(social.pool, id, random), handle }); })}>Make a new recovery code</button>
    </div>
  );
}

function Devices({ social, toast }: { social: SocialClient; toast: (s: string) => void }) {
  const [devs, setDevs] = useState<Device[] | null>(null);
  const load = useCallback(() => { social.devices().then(setDevs, (e) => { toast(errText(e)); setDevs([]); }); }, [social, toast]);
  useEffect(load, [load]);
  return (
    <div className="ig-set">
      <h3>Devices</h3>
      <p>Each device keeps its own message keys and deletes them after about a week. Messages sent to them are forward secret: once the keys are gone, nobody can open those messages from the relays, even with your password, recovery code or key backup. What a device has already opened stays on it.</p>
      {devs === null ? <p>Checking…</p> : devs.map((d) => (
        <div key={d.device} className="row" style={{ padding: '10px 0', borderBottom: '1px solid var(--fx-line)', flexWrap: 'nowrap' }}>
          <span className="fx-dot" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{d.thisDevice ? 'This browser' : `Device ${d.device.slice(0, 4).toUpperCase()}`}</div>
            <div style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{ago(d.since) === 'now' ? 'message key made just now' : `message key made ${ago(d.since)} ago`}</div>
          </div>
          {d.thisDevice ? null : <button className="fx-btn small ghost" onClick={async () => {
            if (!confirm('Stop sending new messages to this device? It keeps what it already has; log out there too if you can.')) return;
            try { await social.removeDevice(d); toast('Device removed'); load(); } catch (e) { toast(errText(e)); }
          }}>Remove</button>}
        </div>
      ))}
      <p style={{ marginTop: 12 }}>To add a device, choose <b>Log in with a QR code</b> on it and scan the code with this phone’s camera.</p>
    </div>
  );
}

function Settings({ social, id, handle, setHandle, onLogout, toast }: {
  social: SocialClient; id: CommunityIdentity; handle: string | null; setHandle: (h: string) => void; onLogout: () => void; toast: (s: string) => void;
}) {
  const [infos, setInfos] = useState<Record<string, RelayInfo | 'down'>>({});
  const [extra, setExtra] = useState<string[]>(loadRelays());
  const [url, setUrl] = useState('');
  const [pass, setPass] = useState('');
  useEffect(() => { for (const u of relayUrls()) void social.pool.info(u).then((i) => setInfos((x) => ({ ...x, [u]: i })), () => setInfos((x) => ({ ...x, [u]: 'down' }))); }, [social, extra]);
  return (
    <div>
      <h2 style={{ fontSize: 20, margin: '4px 0 18px' }}>Settings</h2>
      <AccountSettings social={social} id={id} handle={handle} setHandle={setHandle} toast={toast} />
      <Devices social={social} toast={toast} />
      <div className="ig-set">
        <h3>Appearance</h3>
        <p>White or black, or follow your device.</p>
        <ThemeSwitch />
      </div>
      <div className="ig-set">
        <h3>Relays</h3>
        <p>Every post goes to all of these and the app merges what they return. If one goes down or drops you, the others still carry you.</p>
        {relayUrls().map((u) => {
          const i = infos[u];
          return (
            <div key={u} className="row" style={{ padding: '10px 0', borderBottom: '1px solid var(--fx-line)', flexWrap: 'nowrap' }}>
              <span className={`fx-dot ${i === 'down' ? 'off' : ''}`} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{u.replace(/^https?:\/\//, '')}</div>
                <div style={{ color: 'var(--fx-faint)', fontSize: 12 }}>{!i ? 'checking…' : i === 'down' ? 'not reachable' : `${i.name} · ${i.peers.length} peer${i.peers.length === 1 ? '' : 's'} · ${i.follows_network_moderation ? 'network moderation' : 'own moderation'}`}</div>
              </div>
              {u === COORDINATOR ? <span style={{ color: 'var(--fx-faint)', fontSize: 12 }}>Home</span> : <button className="fx-btn small ghost" onClick={() => { const n = extra.filter((x) => x !== u); saveRelays(n); setExtra(n); }}>Remove</button>}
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
      <div className="ig-set">
        <h3>Key backup file</h3>
        <p>Your key fingerprint is <span className="fx-mono" style={{ color: 'var(--fx-text)' }}>{fingerprint(id.pubkey)}</span>. Download it as a file encrypted with a passphrase, as a second way back in.</p>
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
      </div>
      <div className="ig-set">
        <h3>Log out</h3>
        <p>{handle ? `You can log back in with @${handle} and your password, or with your recovery code.` : 'Without a username or a backup file you can’t get this key back. Add a username first.'}</p>
        <button className="fx-btn small ghost" style={{ color: '#ed4956' }} onClick={() => {
          if (handle || confirm('This key has no username or saved backup here. Log out and lose it?')) onLogout();
        }}>Log out of this browser</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- page

function SignedOut({ onReady }: { onReady: (id: CommunityIdentity) => void }) {
  const [initial] = useState<'login' | 'signup'>(() => (typeof window !== 'undefined' && /signup/.test(window.location.search + window.location.hash) ? 'signup' : 'login'));
  return (
    <div className="ig-auth-page">
      <div className="ig-globe"><GlobeHero /></div>
      <AuthCard onReady={onReady} initial={initial} />
    </div>
  );
}

export default function CommunityPage() {
  const [id, setId] = useState<CommunityIdentity | null | undefined>(undefined);
  const [handle, setHandleState] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(() => (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('predict') ? 'predict' : 'home'));
  const [pay, setPay] = useState<PayRequest | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [person, setPerson] = useState<string | null>(null);
  const [dmPeer, setDmPeer] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [trending, setTrending] = useState<{ tag: string; posts: number }[]>([]);
  const [creating, setCreating] = useState<{ reply?: { id: string; name: string; text?: string } } | null>(null);
  const [version, setVersion] = useState(0);
  const theme = useTheme();
  useEffect(() => { captureInvite(); setId(loadIdentity()); setHandleState(loadHandle()); }, []);
  const social = useMemo(() => (id ? makeClient(id) : null), [id]);
  // Publish this device's message key (and rotate it daily) so people can send it forward-secret messages.
  // Each hour: the day's message key, and putting back this person's own
  // events on any relay that lost them (free hosting can restart empty).
  const upkeep = useCallback(() => {
    if (!social || !id) return;
    void social.ensureDevice().catch(() => {}).then(() => restoreOwnEvents(id)).catch(() => {});
  }, [social, id]);
  useEffect(upkeep, [upkeep]);
  useInterval(upkeep, 60 * 60 * 1000);
  const toast = useCallback((s: string) => { setToastMsg(s); setTimeout(() => setToastMsg((m) => (m === s ? null : m)), 3500); }, []);
  const setHandle = useCallback((h: string) => { saveHandle(h); setHandleState(h); }, []);
  useEffect(() => {
    if (!social) return;
    void social.trending().then(setTrending).catch(() => {});
    void social.loadProfiles([social.me], true).catch(() => {});
    if (!loadHandle()) void accountOf(social.pool, social.me).then((e) => { if (e?.channel) setHandle(e.channel); }).catch(() => {});
  }, [social, setHandle]);
  const ctx = useMemo(() => ({ open: (reply?: { id: string; name: string; text?: string }) => setCreating({ reply }), version }), [version]);

  const go = (t: Tab) => { setTab(t); setPerson(null); if (t !== 'messages') setDmPeer(null); window.scrollTo({ top: 0 }); };
  const openPerson = (k: string) => { setPerson(k); setTab('profile'); window.scrollTo({ top: 0 }); };
  const openTag = (t: string) => { setTag(t); setTab('explore'); setPerson(null); };
  const message = (k: string) => { setDmPeer(k); setTab('messages'); setPerson(null); };
  const payTo = (p: PayRequest) => { setPay(p); setTab('wallet'); setPerson(null); window.scrollTo({ top: 0 }); };
  const navTo = (k: Tab | 'create') => (k === 'create' ? setCreating({}) : k === 'profile' ? openPerson(social!.me) : go(k));
  const isOn = (k: Tab | 'create') => k !== 'create' && tab === k && (k !== 'profile' || !person || person === social?.me);

  if (id === undefined) return <div className="fx ig" />;
  if (!id || !social) {
    return (
      <div className="fx ig">
        <SignedOut onReady={(nid) => { setHandleState(loadHandle()); setId(nid); setTab('home'); }} />
      </div>
    );
  }
  const meAuthor = social.author(social.me);
  const wide = tab === 'market' || tab === 'predict' || tab === 'settings' || tab === 'profile' || tab === 'wallet';
  return (
    <CreateCtx.Provider value={ctx}>
      <div className="fx ig">
        <div className="ig-app">
          <nav className="ig-nav" aria-label="Main">
            <Wordmark size={26} />
            <div className="mark" aria-hidden><Icon name="globe" size={26} /></div>
            {NAV.map((n) => (
              <button key={n.k} className={isOn(n.k) ? 'on' : ''} onClick={() => navTo(n.k)} aria-label={n.label} aria-current={isOn(n.k) ? 'page' : undefined}>
                {n.k === 'profile' ? <span style={{ outline: isOn('profile') ? '2px solid var(--fx-text)' : 'none', borderRadius: '50%', display: 'inline-flex' }}><Avatar a={meAuthor} size={24} /></span> : <Icon name={n.ico} fill={isOn(n.k) && n.k === 'home'} />}
                <span className="lbl">{n.label}</span>
              </button>
            ))}
            <div className="spacer" />
            <button onClick={() => theme.set(theme.mode === 'dark' ? 'light' : 'dark')} aria-label={theme.mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
              <Icon name={theme.mode === 'dark' ? 'sun' : 'moon'} /><span className="lbl">{theme.mode === 'dark' ? 'Light mode' : 'Dark mode'}</span>
            </button>
            <button className={tab === 'settings' ? 'on' : ''} onClick={() => go('settings')} aria-label="Settings"><Icon name="menu" /><span className="lbl">Settings</span></button>
          </nav>

          <header className="ig-top">
            <Wordmark size={24} />
            <button className="ig-icon" onClick={() => go('spaces')} aria-label="Spaces"><Icon name="hash" /></button>
            <button className="ig-icon" onClick={() => go('market')} aria-label="Market"><Icon name="bag" /></button>
            <button className="ig-icon" onClick={() => go('wallet')} aria-label="Wallet"><Icon name="wallet" /></button>
            <button className="ig-icon" onClick={() => go('crypto')} aria-label="Crypto"><Icon name="trend" /></button>
            <button className="ig-icon" onClick={() => go('discover')} aria-label="Discover"><Icon name="flame" /></button>
            <button className="ig-icon" onClick={() => go('messages')} aria-label="Messages"><Icon name="send" /></button>
          </header>

          <div className="ig-main">
            <main className={`ig-col ${wide ? '' : 'narrow'}`} style={{ padding: undefined }}>
              {tab === 'home' ? <HomeFeed social={social} onPerson={openPerson} onTag={openTag} toast={toast} />
                : tab === 'predict' ? <PredictView social={social} onPerson={openPerson} toast={toast} />
                : tab === 'spaces' ? <Spaces social={social} onPerson={openPerson} onTag={openTag} toast={toast} />
                : tab === 'market' ? <MarketView social={social} onPerson={openPerson} onPay={payTo} toast={toast} />
                : tab === 'swap' || tab === 'earn' || tab === 'crypto' ? (
                  <>
                    <div className="fx-seg" role="tablist" aria-label="Crypto">
                      {([['crypto', 'Markets'], ['swap', 'Swap'], ['earn', 'Earn']] as const).map(([k, l]) => (
                        <button key={k} role="tab" aria-selected={tab === k} className={`fx-chip ${tab === k ? 'on' : ''}`} onClick={() => go(k)}>{l}</button>
                      ))}
                    </div>
                    {tab === 'swap' ? <SwapView toast={toast} /> : tab === 'earn' ? <EarnView toast={toast} /> : <CryptoView social={social} toast={toast} />}
                  </>
                )
                : tab === 'wallet' ? <><BaseReceiveCard social={social} toast={toast} /><WalletView social={social} pay={pay} clearPay={() => setPay(null)} toast={toast} /></>
                : tab === 'explore' ? <Explore social={social} onPerson={openPerson} tag={tag} setTag={setTag} toast={toast} />
                : tab === 'discover' ? <DiscoverView social={social} onMessage={message} toast={toast} />
                : tab === 'messages' ? <Messages social={social} openPeer={dmPeer} toast={toast} />
                : tab === 'groups' ? <Groups social={social} toast={toast} />
                : tab === 'profile' ? <Profile key={person ?? social.me} social={social} pubkey={person ?? social.me} onTag={openTag} onMessage={message} toast={toast} onPerson={openPerson} onPay={payTo} handle={handle} onSettings={() => go('settings')} />
                : <Settings social={social} id={id} handle={handle} setHandle={setHandle} toast={toast} onLogout={() => { forgetIdentity(); setHandleState(null); setId(null); }} />}
            </main>
            {tab === 'home' || tab === 'explore' ? (
              <aside className="ig-right">
                <div className="ig-me">
                  <Avatar a={meAuthor} size={44} />
                  <div style={{ minWidth: 0 }}><b>{handle ?? fingerprint(social.me)}</b><span>{nameOf(meAuthor)}</span></div>
                  <button className="ig-link inline" style={{ fontSize: 12 }} onClick={() => go('settings')}>Settings</button>
                </div>
                <div className="ig-sect"><span>Trending today</span><button className="ig-link inline" style={{ fontSize: 12, color: 'var(--fx-text)' }} onClick={() => go('explore')}>See all</button></div>
                {trending.length ? trending.slice(0, 7).map((t) => (
                  <button key={t.tag} className="ig-trend" onClick={() => openTag(t.tag)}>#{t.tag}<span>{t.posts} post{t.posts === 1 ? '' : 's'}</span></button>
                )) : <span style={{ color: 'var(--fx-faint)' }}>Nothing trending yet.</span>}
                {meAuthor.profile?.interests?.length ? (
                  <>
                    <div className="ig-sect" style={{ marginTop: 22 }}><span>Your interests</span></div>
                    <div className="row" style={{ gap: 6 }}>{meAuthor.profile.interests.map((t) => <button key={t} className="fx-chip" onClick={() => openTag(t)}>#{t}</button>)}</div>
                  </>
                ) : null}
                <div className="ig-foot">
                  <a href="/">About</a> · <a href={REPO} target="_blank" rel="noreferrer">Source</a> · <a href="#" onClick={(e) => { e.preventDefault(); go('settings'); }}>Relays</a> · <a href="/console">Console</a><br />
                  Every post here was signature-checked in this browser.<br />© Collective · open source, MIT
                </div>
              </aside>
            ) : null}
          </div>

          <nav className="ig-tabbar" aria-label="Main">
            {(['home', 'explore', 'create', 'predict', 'profile'] as const).map((k) => {
              const n = NAV.find((x) => x.k === k)!;
              return (
                <button key={k} onClick={() => navTo(k)} aria-label={n.label} aria-current={isOn(k) ? 'page' : undefined}>
                  {k === 'profile' ? <Avatar a={meAuthor} size={26} /> : <Icon name={n.ico} fill={isOn(k) && k === 'home'} size={26} />}
                </button>
              );
            })}
          </nav>
        </div>

        {creating ? (
          <Modal title={creating.reply ? `Reply to ${creating.reply.name}` : 'Create new post'} onClose={() => setCreating(null)}>
            <div className="row" style={{ gap: 10, marginBottom: 10 }}><Avatar a={meAuthor} size={32} /><b>{handle ?? nameOf(meAuthor)}</b></div>
            {creating.reply?.text ? <p className="ai-tag" style={{ margin: '0 0 8px' }}>Suggested by on-device AI. Edit it to make it yours.</p> : null}
            <Composer initial={creating.reply?.text} placeholder={creating.reply ? 'Write a reply…' : 'Write a caption, add photos. #tags work'} onSend={async (t, p) => {
              try { await social.post(t, p, creating.reply?.id); setCreating(null); toast('Shared to your relays'); setVersion((v) => v + 1); } catch (e) { toast(errText(e)); throw e; }
            }} />
            <p style={{ color: 'var(--fx-faint)', fontSize: 12, margin: '12px 0 0' }}>Posts are public and signed with your key. Only you can delete them.</p>
          </Modal>
        ) : null}
        {toastMsg ? <div className="fx-toast" role="status">{toastMsg}</div> : null}
      </div>
    </CreateCtx.Provider>
  );
}
