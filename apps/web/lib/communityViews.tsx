'use client';
// Interests, the market and the wallet for the web community.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fingerprint } from '@core/community';
import type { MarketCategory, MarketItem } from '@core/market';
import { CATEGORY_LABELS, CURRENCIES, MARKET_CATEGORIES, formatPrice } from '@core/market';
import type { Author, SocialClient } from '@core/socialClient';
import type { SolanaCluster, Wallet } from '@core/wallet';
import {
  BASE_FEE_LAMPORTS, CLUSTERS, LAMPORTS_PER_SOL, MIN_WALLET_PASSPHRASE, SolanaRpc, explorerUrl, formatSol, isAddress, lockWallet, lockedAddress,
  newWallet, parseSol, send, unlockWallet,
} from '@core/wallet';
import { random } from './community';
import { Avatar, Img, Modal, ago, errText, nameOf, toJpeg } from './communityUi';
import { forgetWallet, loadCluster, loadLockedWallet, saveCluster, saveLockedWallet } from './wallet';
import { baseAddress, listingCharge } from '@core/basePay';
import { BASE_EXPLORER } from '@core/swap';
import { BasePayModal } from './basePayView';

// ---------------------------------------------------------------- interests

export const INTERESTS = [
  'news', 'world', 'tech', 'ai', 'science', 'business', 'finance', 'crypto', 'startups', 'politics', 'climate', 'health',
  'fitness', 'sports', 'football', 'cricket', 'music', 'movies', 'gaming', 'art', 'design', 'photography', 'books',
  'food', 'travel', 'fashion', 'education', 'space',
];

export function InterestPicker({ value, onChange, max = 12 }: { value: string[]; onChange: (v: string[]) => void; max?: number }) {
  const [custom, setCustom] = useState('');
  const toggle = (t: string) => onChange(value.includes(t) ? value.filter((x) => x !== t) : value.length < max ? [...value, t] : value);
  const extra = value.filter((v) => !INTERESTS.includes(v));
  const add = () => {
    const t = custom.trim().toLowerCase().replace(/^#/, '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 30);
    if (t && !value.includes(t) && value.length < max) onChange([...value, t]);
    setCustom('');
  };
  return (
    <div>
      <div className="fx-interests">
        {[...INTERESTS, ...extra].map((t) => (
          <button key={t} type="button" className={`fx-chip ${value.includes(t) ? 'on' : ''}`} onClick={() => toggle(t)} aria-pressed={value.includes(t)}>#{t}</button>
        ))}
      </div>
      <div className="row" style={{ marginTop: 10, flexWrap: 'nowrap' }}>
        <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Add your own topic" aria-label="Add your own topic"
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        <button className="fx-btn small ghost" type="button" onClick={add}>Add</button>
      </div>
      <p style={{ color: 'var(--fx-faint)', fontSize: 12, margin: '8px 0 0' }}>{value.length}/{max} chosen. Interests are public on your profile.</p>
    </div>
  );
}

export function EditInterests({ social, onClose, toast }: { social: SocialClient; onClose: () => void; toast: (s: string) => void }) {
  const [value, setValue] = useState<string[]>(social.author(social.me).profile?.interests ?? []);
  return (
    <Modal title="Your interests" onClose={onClose}>
      <InterestPicker value={value} onChange={setValue} />
      <button className="fx-btn" style={{ marginTop: 16 }} onClick={async () => {
        try { await social.setInterests(value); toast('Interests saved: your For you feed follows them'); onClose(); } catch (e) { toast(errText(e)); }
      }}>Save</button>
    </Modal>
  );
}

// ---------------------------------------------------------------- market

type SellerItem = MarketItem & { seller: Author };
export interface PayRequest { to: string; amount?: string; note?: string }

const CAT_ICON: Record<MarketCategory, string> = {
  electronics: '📱', fashion: '👕', home: '🛋', vehicles: '🚲', books: '📚', art: '🎨', services: '🛠', digital: '💾', sports: '⚽', other: '📦',
};

export function MarketView({ social, onPerson, onPay, toast }: {
  social: SocialClient; onPerson: (k: string) => void; onPay: (p: PayRequest) => void; toast: (s: string) => void;
}) {
  const [cat, setCat] = useState<MarketCategory | undefined>();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<SellerItem[] | null>(null);
  const [open, setOpen] = useState<SellerItem | null>(null);
  const [selling, setSelling] = useState(false);
  const load = useCallback(async () => {
    try { setItems(await social.market(cat, search)); } catch (e) { toast(errText(e)); setItems([]); }
  }, [social, cat, search, toast]);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="fx-feed">
      <div className="fx-panel fx-edge" style={{ padding: 18 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <div className="fx-kicker">Market</div>
            <div style={{ fontSize: 22, fontWeight: 800, marginTop: 6 }}>Buy and sell with anyone</div>
          </div>
          <button className="fx-btn" onClick={() => setSelling(true)}>+ Sell something</button>
        </div>
        <form style={{ marginTop: 14 }} onSubmit={(e) => { e.preventDefault(); setSearch(q); }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search listings, press Enter" aria-label="Search listings" />
        </form>
        <div className="row" style={{ marginTop: 12, gap: 8 }}>
          <button className={`fx-chip ${!cat ? 'on' : ''}`} onClick={() => setCat(undefined)}>All</button>
          {MARKET_CATEGORIES.map((c) => (
            <button key={c} className={`fx-chip ${cat === c ? 'on' : ''}`} onClick={() => setCat(c)}>{CAT_ICON[c]} {CATEGORY_LABELS[c]}</button>
          ))}
        </div>
      </div>
      {items === null ? <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>Loading listings from relays…</div>
        : items.length === 0 ? <div className="fx-panel" style={{ padding: 28, textAlign: 'center', color: 'var(--fx-muted)' }}>Nothing listed here yet. Be the first to sell something.</div>
          : (
            <div className="fx-market">
              {items.map((it) => (
                <button key={it.event.id} className="fx-panel fx-item" onClick={() => setOpen(it)}>
                  <div className="ph">{it.listing.images?.[0] ? <Img key={it.listing.images[0]} load={() => social.image(it.listing.images![0])} alt={it.listing.title} /> : CAT_ICON[it.category]}</div>
                  <div className="bd">
                    <div className="pr">{formatPrice(it.listing)}</div>
                    <div className="tt">{it.listing.title}</div>
                    <div className="mt">{it.listing.area ? `${it.listing.area} · ` : ''}{ago(it.event.created_at)} · {nameOf(it.seller)}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
      <p style={{ color: 'var(--fx-faint)', fontSize: 12.5 }}>Listings are signed by their sellers and public. The market holds no money and can’t settle disputes: agree the details in chat, meet somewhere safe, and only pay in a way you trust.</p>
      {open ? <ItemModal item={open} social={social} onClose={() => setOpen(null)} onPerson={onPerson} onPay={onPay} toast={toast} onChanged={load} /> : null}
      {selling ? <SellModal social={social} onClose={() => setSelling(false)} onListed={() => { setSelling(false); void load(); }} toast={toast} /> : null}
    </div>
  );
}

function ItemModal({ item, social, onClose, onPerson, onPay, toast, onChanged }: {
  item: SellerItem; social: SocialClient; onClose: () => void; onPerson: (k: string) => void; onPay: (p: PayRequest) => void;
  toast: (s: string) => void; onChanged: () => void;
}) {
  const [msg, setMsg] = useState('Hi! Is this still available?');
  const [paying, setPaying] = useState(false);
  const mine = item.event.pubkey === social.me;
  const l = item.listing;
  const charge = listingCharge(l);
  if (paying && charge && l.pay_base) {
    return (
      <BasePayModal payee={l.pay_base} payeeName={nameOf(item.seller)} charge={charge} title={`Pay for “${l.title}”`} toast={toast}
        onClose={() => setPaying(false)}
        onPaid={async (p) => {
          try { await social.askSeller(item, `I paid ${p.amount} ${p.asset} on Base for “${l.title}”: ${BASE_EXPLORER}/tx/${p.hash}`); toast('Receipt sent to the seller: see Messages'); }
          catch (e) { toast(errText(e)); }
        }} />
    );
  }
  return (
    <Modal title={l.title} onClose={onClose}>
      {l.images?.length ? <div className={`fx-imgs ${l.images.length === 1 ? 'one' : ''}`} style={{ marginTop: 0 }}>{l.images.map((h) => <Img key={h} load={() => social.image(h)} alt={l.title} />)}</div> : null}
      <div className="pr" style={{ fontSize: 28, fontWeight: 800, marginTop: 12 }}>{formatPrice(l)}</div>
      <div style={{ color: 'var(--fx-faint)', fontSize: 13 }}>{CATEGORY_LABELS[item.category]}{l.condition ? ` · ${l.condition}` : ''}{l.area ? ` · ${l.area}` : ''} · listed {ago(item.event.created_at)}</div>
      {l.description ? <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{l.description}</p> : null}
      <button className="row" onClick={() => { onClose(); onPerson(item.event.pubkey); }} style={{ background: 'none', border: 0, color: 'var(--fx-text)', cursor: 'pointer', padding: '8px 0', flexWrap: 'nowrap' }}>
        <Avatar a={item.seller} size={36} />
        <span style={{ textAlign: 'left' }}><b>{nameOf(item.seller)}</b><br /><span className="fx-mono" style={{ fontSize: 11, color: 'var(--fx-faint)' }}>seller · key {fingerprint(item.event.pubkey)}</span></span>
      </button>
      {mine ? (
        <button className="fx-btn ghost" style={{ marginTop: 10 }} onClick={async () => {
          try { await social.remove(item.event.id); toast('Listing removed'); onClose(); onChanged(); } catch (e) { toast(errText(e)); }
        }}>Mark as sold (remove listing)</button>
      ) : (
        <>
          <label>Message the seller (end-to-end encrypted)</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input value={msg} onChange={(e) => setMsg(e.target.value)} maxLength={500} />
            <button className="fx-btn small" disabled={!msg.trim()} onClick={async () => {
              try { await social.askSeller(item, msg.trim()); toast('Message sent: see Messages'); onClose(); } catch (e) { toast(errText(e)); }
            }}>Send</button>
          </div>
          {l.pay ? (
            <button className="fx-btn ghost" style={{ marginTop: 12 }} onClick={() => { onClose(); onPay({ to: l.pay!, amount: l.currency === 'SOL' ? l.price : undefined, note: l.title }); }}>
              ⛓ Pay with my wallet
            </button>
          ) : null}
          {charge ? (
            <button className="fx-btn ghost" data-test="pay-base" style={{ marginTop: 12 }} onClick={() => setPaying(true)}>
              ◆ Pay with crypto on Base (USDC or ETH)
            </button>
          ) : null}
        </>
      )}
    </Modal>
  );
}

function SellModal({ social, onClose, onListed, toast }: { social: SocialClient; onClose: () => void; onListed: () => void; toast: (s: string) => void }) {
  const myWallet = social.author(social.me).profile?.wallet;
  const myBase = baseAddress(social.author(social.me).profile?.wallet_base);
  const [payToBase, setPayToBase] = useState(!!myBase);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<MarketCategory>('electronics');
  const [price, setPrice] = useState('');
  const [currency, setCurrency] = useState<string>('USD');
  const [condition, setCondition] = useState('');
  const [area, setArea] = useState('');
  const [description, setDescription] = useState('');
  const [payToWallet, setPayToWallet] = useState(!!myWallet);
  const [photos, setPhotos] = useState<{ bytes: Uint8Array; url: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  return (
    <Modal title="Sell something" onClose={onClose}>
      <label>Title</label><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} placeholder="What are you selling?" />
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div style={{ flex: 1 }}>
          <label>Category</label>
          <select value={category} onChange={(e) => setCategory(e.target.value as MarketCategory)}>
            {MARKET_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
          </select>
        </div>
        <div style={{ flex: 1 }}>
          <label>Condition</label><input value={condition} onChange={(e) => setCondition(e.target.value)} maxLength={30} placeholder="New, like new, used…" />
        </div>
      </div>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div style={{ flex: 2 }}><label>Price</label><input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="25 or 0 for free" /></div>
        <div style={{ flex: 1 }}>
          <label>Currency</label>
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
        </div>
      </div>
      <label>Area (optional)</label><input value={area} onChange={(e) => setArea(e.target.value)} maxLength={60} placeholder="City or neighbourhood, never your address" />
      <label>Description</label><textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} rows={4} />
      <input ref={file} type="file" accept="image/*" multiple hidden onChange={async (e) => {
        const fs = [...(e.target.files ?? [])].slice(0, 4 - photos.length);
        e.target.value = '';
        try {
          const got = await Promise.all(fs.map(async (f) => { const bytes = await toJpeg(f); return { bytes, url: URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' })) }; }));
          setPhotos((p) => [...p, ...got].slice(0, 4));
        } catch (x) { toast(errText(x)); }
      }} />
      <div className="row" style={{ marginTop: 12 }}>
        {photos.map((p, i) => (
          <button key={p.url} onClick={() => setPhotos((x) => x.filter((_, j) => j !== i))} style={{ padding: 0, border: 0, background: 'none', cursor: 'pointer' }} aria-label="Remove photo">
            <img src={p.url} alt="" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10 }} />
          </button>
        ))}
        {photos.length < 4 ? <button className="fx-btn small ghost" onClick={() => file.current?.click()}>🖼 Add photos ({photos.length}/4)</button> : null}
      </div>
      {myWallet ? (
        <label className="row" style={{ cursor: 'pointer', marginTop: 12 }}>
          <input type="checkbox" checked={payToWallet} onChange={(e) => setPayToWallet(e.target.checked)} style={{ width: 'auto' }} />
          Let buyers pay my wallet ({myWallet.slice(0, 4)}…{myWallet.slice(-4)})
        </label>
      ) : <p style={{ color: 'var(--fx-faint)', fontSize: 12.5 }}>Set up a wallet and publish its address to let buyers pay you in SOL.</p>}
      {myBase ? (
        <label className="row" style={{ cursor: 'pointer', marginTop: 8 }}>
          <input type="checkbox" data-test="pay-to-base" checked={payToBase} onChange={(e) => setPayToBase(e.target.checked)} style={{ width: 'auto' }} />
          Let buyers pay my Base address in USDC or ETH ({myBase.slice(0, 6)}…{myBase.slice(-4)})
        </label>
      ) : <p style={{ color: 'var(--fx-faint)', fontSize: 12.5 }}>Publish a Base address in Wallet to let buyers pay you in USDC or ETH.</p>}
      <p style={{ color: 'var(--fx-faint)', fontSize: 12 }}>Your listing and photos are public and signed by your key. Photos are re-encoded, which removes their location data.</p>
      <button className="fx-btn" disabled={busy || !title.trim() || !price.trim()} onClick={async () => {
        setBusy(true);
        try {
          await social.sell(category, { title, price: price.trim(), currency, condition, area, description, pay: payToWallet ? myWallet : undefined, pay_base: payToBase && myBase ? myBase : undefined }, photos.map((p) => p.bytes));
          toast('Listed: signed and sent to your relays');
          onListed();
        } catch (e) { toast(errText(e)); setBusy(false); }
      }}>{busy ? 'Publishing…' : 'Publish listing'}</button>
    </Modal>
  );
}

// ---------------------------------------------------------------- wallet

export function WalletView({ social, pay, clearPay, toast }: { social: SocialClient; pay: PayRequest | null; clearPay: () => void; toast: (s: string) => void }) {
  const [locked, setLocked] = useState<string | null>(() => loadLockedWallet());
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [cluster, setCluster] = useState<SolanaCluster>(() => loadCluster());
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [history, setHistory] = useState<{ signature: string; blockTime: number | null; err: unknown }[]>([]);
  const [to, setTo] = useState(pay?.to ?? '');
  const [amount, setAmount] = useState(pay?.amount ?? '');
  const [confirm, setConfirm] = useState(false);
  const [lastSig, setLastSig] = useState<string | null>(null);
  const rpc = new SolanaRpc(cluster);
  const published = social.author(social.me).profile?.wallet;

  useEffect(() => { if (pay) { setTo(pay.to); setAmount(pay.amount ?? ''); } }, [pay]);

  const refresh = useCallback(async () => {
    if (!wallet) return;
    try {
      setBalance(await rpc.balance(wallet.address));
      setHistory(await rpc.history(wallet.address, 10));
      setErr(null);
    } catch (e) { setErr(`Can’t reach Solana ${cluster}: ${errText(e)}`); }
  }, [wallet, cluster]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void refresh(); }, [refresh]);

  if (!locked) {
    return (
      <div className="fx-feed">
        <div className="fx-panel fx-edge fx-wallet-card">
          <div className="fx-kicker">Wallet</div>
          <div style={{ fontSize: 26, fontWeight: 800, margin: '8px 0' }}>Your keys, your coins</div>
          <p style={{ color: 'var(--fx-muted)', marginTop: 0 }}>A Solana wallet created in this browser. The private key is encrypted with your passphrase and never leaves this device: no relay, coordinator or company ever sees it, and nobody can recover it for you.</p>
          <div className="fx-warn">Test networks only for now (tokens with no value). Real-money transfers stay off until the wallet passes an independent security review.</div>
          <label>Passphrase ({MIN_WALLET_PASSPHRASE}+ characters)</label>
          <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
          <label>Repeat passphrase</label>
          <input type="password" value={pass2} onChange={(e) => setPass2(e.target.value)} autoComplete="new-password" />
          {err ? <div style={{ color: 'var(--fx-red)', marginTop: 8 }}>{err}</div> : null}
          <button className="fx-btn" style={{ marginTop: 16 }} disabled={busy || pass.length < MIN_WALLET_PASSPHRASE || pass !== pass2} onClick={async () => {
            setBusy(true); setErr(null);
            try {
              const w = newWallet(random);
              const l = await lockWallet(w, pass, random);
              saveLockedWallet(l); setLocked(l); setWallet(w); setPass(''); setPass2('');
              toast('Wallet created. Download an encrypted backup next.');
            } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
          }}>{busy ? 'Encrypting…' : 'Create wallet'}</button>
          <ImportWallet onImported={(l) => { saveLockedWallet(l); setLocked(l); toast('Wallet file imported: unlock it with its passphrase'); }} />
        </div>
      </div>
    );
  }

  if (!wallet) {
    return (
      <div className="fx-feed">
        <div className="fx-panel fx-edge fx-wallet-card">
          <div className="fx-kicker">Wallet locked</div>
          <div className="fx-addr" style={{ margin: '10px 0' }}>{lockedAddress(locked)}</div>
          <form onSubmit={async (e) => {
            e.preventDefault(); setBusy(true); setErr(null);
            try { setWallet(await unlockWallet(locked, pass)); setPass(''); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
          }}>
            <label>Passphrase</label>
            <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" autoFocus />
            {err ? <div style={{ color: 'var(--fx-red)', marginTop: 8 }}>{err}</div> : null}
            <button className="fx-btn" style={{ marginTop: 14 }} disabled={busy || !pass}>{busy ? 'Unlocking…' : 'Unlock'}</button>
          </form>
          {pay ? <p style={{ color: 'var(--fx-muted)', fontSize: 13 }}>Unlock to pay {pay.note ? `for “${pay.note}”` : pay.to}.</p> : null}
        </div>
      </div>
    );
  }

  let lamports: bigint | null = null;
  let amountErr: string | null = null;
  if (amount.trim()) { try { lamports = parseSol(amount); } catch (e) { amountErr = errText(e); } }
  const toErr = to && !isAddress(to) ? 'That is not a Solana address.' : to === wallet.address ? 'That is your own address.' : null;
  const canSend = !!lamports && !toErr && !!to;

  return (
    <div className="fx-feed">
      <div className="fx-panel fx-edge fx-wallet-card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="fx-kicker">Wallet · {CLUSTERS[cluster].label}</div>
          <div className="row">
            <select value={cluster} onChange={(e) => { const c = e.target.value as SolanaCluster; saveCluster(c); setCluster(c); setBalance(null); }} style={{ width: 'auto' }} aria-label="Network">
              <option value="devnet">Devnet</option>
              <option value="testnet">Testnet</option>
              <option value="mainnet-beta" disabled>Mainnet (after security review)</option>
            </select>
            <button className="fx-btn small ghost" onClick={() => { setWallet(null); setBalance(null); clearPay(); }}>🔒 Lock</button>
          </div>
        </div>
        <div className="bal">{balance === null ? '…' : formatSol(balance)} <span style={{ fontSize: 20, color: 'var(--fx-muted)' }}>SOL</span></div>
        <div className="fx-addr">{wallet.address}</div>
        <div className="row" style={{ marginTop: 14 }}>
          <button className="fx-btn small ghost" onClick={async () => { try { await navigator.clipboard.writeText(wallet.address); toast('Address copied'); } catch { toast('Copy failed: select the address instead'); } }}>Copy address</button>
          <button className="fx-btn small ghost" onClick={async () => {
            try { await social.setWallet(published === wallet.address ? null : wallet.address); toast(published === wallet.address ? 'Address removed from your profile' : 'Address published: people can pay you'); } catch (e) { toast(errText(e)); }
          }}>{published === wallet.address ? 'Unpublish from profile' : 'Publish on my profile'}</button>
          <button className="fx-btn small ghost" disabled={busy} onClick={async () => {
            setBusy(true);
            try { const s = await rpc.airdrop(wallet.address, LAMPORTS_PER_SOL); toast(`Requested 1 test SOL (${s.slice(0, 8)}…)`); setTimeout(refresh, 4000); } catch (e) { toast(errText(e)); } finally { setBusy(false); }
          }}>Get 1 test SOL</button>
          <button className="fx-btn small ghost" onClick={refresh}>↻ Refresh</button>
        </div>
        {err ? <div className="fx-warn" style={{ marginTop: 14 }}>{err}</div> : null}
      </div>

      <div className="fx-panel" style={{ padding: 20 }}>
        <div className="fx-kicker">Send{pay?.note ? ` · for “${pay.note}”` : ''}</div>
        <label>To (Solana address)</label>
        <input value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="Recipient address" spellCheck={false} />
        {toErr ? <div style={{ color: 'var(--fx-red)', fontSize: 13, marginTop: 4 }}>{toErr}</div> : null}
        <label>Amount (SOL)</label>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0.5" />
        {amountErr ? <div style={{ color: 'var(--fx-red)', fontSize: 13, marginTop: 4 }}>{amountErr}</div> : null}
        <p style={{ color: 'var(--fx-faint)', fontSize: 12.5 }}>Network fee about {formatSol(BASE_FEE_LAMPORTS)} SOL. Blockchain payments can’t be reversed.</p>
        <button className="fx-btn" disabled={!canSend} onClick={() => setConfirm(true)}>Review payment</button>
        {lastSig ? <p style={{ fontSize: 13 }}>Sent: <a href={explorerUrl(lastSig, cluster)} target="_blank" rel="noopener noreferrer">view on Solana Explorer</a></p> : null}
      </div>

      <div className="fx-panel" style={{ padding: 20 }}>
        <div className="fx-kicker" style={{ marginBottom: 8 }}>Recent activity</div>
        {history.length ? history.map((h) => (
          <div key={h.signature} className="row" style={{ justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px dashed var(--fx-line)', flexWrap: 'nowrap' }}>
            <a className="fx-mono" style={{ fontSize: 12.5 }} href={explorerUrl(h.signature, cluster)} target="_blank" rel="noopener noreferrer">{h.signature.slice(0, 20)}…</a>
            <span style={{ color: h.err ? 'var(--fx-red)' : 'var(--fx-faint)', fontSize: 12 }}>{h.err ? 'failed' : h.blockTime ? ago(h.blockTime) : 'pending'}</span>
          </div>
        )) : <span style={{ color: 'var(--fx-faint)', fontSize: 13 }}>No transactions yet.</span>}
      </div>

      <BackupWallet locked={locked} onForget={() => { forgetWallet(); setLocked(null); setWallet(null); }} />

      {confirm && lamports ? (
        <Modal title="Confirm payment" onClose={() => setConfirm(false)}>
          <p style={{ marginTop: 0 }}>Send <b>{formatSol(lamports)} SOL</b> on <b>{cluster}</b> to:</p>
          <div className="fx-addr" style={{ fontSize: 15, color: 'var(--fx-text)', padding: 12, border: '1px solid var(--fx-line)', borderRadius: 10 }}>{to}</div>
          <p style={{ color: 'var(--fx-muted)', fontSize: 13 }}>Check every character of the address. Total with fee: {formatSol(lamports + BASE_FEE_LAMPORTS)} SOL.</p>
          <button className="fx-btn" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              const sig = await send(rpc, wallet, to, amount);
              setLastSig(sig); setConfirm(false); setAmount(''); clearPay();
              toast('Payment sent');
              setTimeout(refresh, 3000);
            } catch (e) { toast(errText(e)); } finally { setBusy(false); }
          }}>{busy ? 'Signing and sending…' : 'Sign and send'}</button>
        </Modal>
      ) : null}
    </div>
  );
}

function ImportWallet({ onImported }: { onImported: (locked: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <input ref={ref} type="file" accept="application/json,.json" hidden onChange={async (e) => {
        const f = e.target.files?.[0]; e.target.value = '';
        if (!f) return;
        try {
          const text = (await f.text()).trim();
          lockedAddress(text);
          onImported(text);
        } catch { setErr('That is not a Collective wallet file.'); }
      }} />
      <button className="fx-btn small ghost" style={{ marginTop: 12, marginLeft: 8 }} onClick={() => ref.current?.click()}>Import a wallet file</button>
      {err ? <div style={{ color: 'var(--fx-red)', marginTop: 8 }}>{err}</div> : null}
    </>
  );
}

function BackupWallet({ locked, onForget }: { locked: string; onForget: () => void }) {
  return (
    <div className="fx-panel" style={{ padding: 20 }}>
      <div className="fx-kicker">Backup</div>
      <p style={{ color: 'var(--fx-muted)', fontSize: 14 }}>The wallet file is encrypted with your passphrase. Keep a copy somewhere safe: without it and the passphrase, nobody can recover the coins.</p>
      <div className="row">
        <button className="fx-btn small" onClick={() => {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([locked], { type: 'application/json' }));
          a.download = `collective-wallet-${lockedAddress(locked).slice(0, 6)}.json`;
          a.click();
        }}>Download encrypted wallet file</button>
        <button className="fx-btn small ghost" style={{ color: 'var(--fx-red)' }} onClick={() => {
          if (confirm('Remove this wallet from this browser? Without a backup file and passphrase, any coins in it are lost.')) onForget();
        }}>Remove from this browser</button>
      </div>
    </div>
  );
}
