'use client';
// Crypto: Base tokens shown like stocks (prices, 24-hour change, charts, a
// watchlist and a portfolio from the person's own wallet). Buying and selling
// is the Swap, embedded on each token's page: trades go from the person's
// wallet through KyberSwap and Collective never holds funds. Market data is
// GeckoTerminal's free public API; balances are read from Base directly.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Basis, Candle, Fill, MarketRow, Range } from '@core/markets';
import { MARKET_TOKENS, RANGES, STABLES, fetchCandles, fetchMarkets, ledger, loadFills, rangeChange, unrealized } from '@core/markets';
import type { Market } from '@core/predict';
import { yesChance } from '@core/predict';
import type { Token } from '@core/swap';
import { BASE_RPC, balanceOfData, decodeUint, isNative } from '@core/swap';
import type { SocialClient } from '@core/socialClient';
import { errText, useInterval } from './communityUi';
import { SwapView } from './swapView';

const WATCH_KEY = 'collective.crypto.watch.v1';
const CACHE_KEY = 'collective.crypto.rows.v1';
type View = 'all' | 'watch' | 'mine';
type Sort = 'volume' | 'change' | 'cap';

export function fmtPrice(p: number): string {
  if (p >= 1000) return '$' + p.toLocaleString('en', { maximumFractionDigits: 0 });
  if (p >= 1) return '$' + p.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return '$' + p.toLocaleString('en', { maximumSignificantDigits: 4 });
}
const big = (n: number | null) => (n === null ? '—' : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`);
const usd = (n: number) => (Math.abs(n) >= 1000 ? n.toLocaleString('en', { maximumFractionDigits: 0 }) : n.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const signedUsd = (n: number) => `${n >= 0 ? '+' : '−'}$${usd(Math.abs(n))}`;
const pct = (n: number | null) => (n === null ? '' : `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(2)}%`);
const qty = (n: number) => n.toLocaleString('en', { maximumSignificantDigits: 6 });
/** Words that tie a token to Predict questions (ETH questions say "Ethereum"). */
const ALIASES: Record<string, string[]> = { ETH: ['ethereum', 'eth'], cbBTC: ['bitcoin', 'btc'], cbETH: ['cbeth'] };

function provider(): { request(a: { method: string; params?: unknown[] }): Promise<unknown> } | null {
  return typeof window === 'undefined' ? null : ((window as unknown as { ethereum?: never }).ethereum ?? null);
}
async function rpc(method: string, params: unknown[]): Promise<string> {
  const res = await fetch(BASE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result as string;
}
async function walletBalances(account: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  await Promise.all(MARKET_TOKENS.map(async (t) => {
    try {
      const raw = isNative(t) ? BigInt(await rpc('eth_getBalance', [account, 'latest'])) : decodeUint(await rpc('eth_call', [{ to: t.address, data: balanceOfData(account) }, 'latest']));
      if (raw > 0n) out[t.symbol] = Number(raw) / 10 ** t.decimals;
    } catch { /* skip */ }
  }));
  return out;
}

export function CryptoView({ social, toast }: { social: SocialClient; toast: (s: string) => void }) {
  // The last prices seen, shown at once while fresh ones load (this tab only).
  const [rows, setRows] = useState<MarketRow[] | null>(() => {
    try { const v = JSON.parse(sessionStorage.getItem(CACHE_KEY) ?? 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
  });
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<View>('all');
  const [sort, setSort] = useState<Sort>('volume');
  const [open, setOpen] = useState<string | null>(null);
  const [watch, setWatch] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem(WATCH_KEY) ?? '[]')); } catch { return new Set(); }
  });
  const [account, setAccount] = useState<string | null>(null);
  const [held, setHeld] = useState<Record<string, number>>({});
  const [fills, setFills] = useState<Fill[]>([]);
  const [markets, setMarkets] = useState<Market[]>([]);

  const [retry, setRetry] = useState(0);
  const load = useCallback(async () => {
    try {
      const r = await fetchMarkets();
      setRows(r); setErr(null);
      try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(r)); } catch { /* ignore */ }
    } catch (e) { setErr(errText(e)); setTimeout(() => setRetry((n) => n + 1), 10000); }
  }, []);
  useEffect(() => { void load(); }, [load, retry]);
  useInterval(load, 60000);

  // The wallet, if the person already connected it here (no prompt).
  const refreshWallet = useCallback(async () => {
    const p = provider();
    if (!p) return;
    try {
      const a = ((await p.request({ method: 'eth_accounts' })) as string[])[0] ?? null;
      setAccount(a);
      if (a) { setHeld(await walletBalances(a)); setFills(loadFills(localStorage, a)); }
    } catch { /* no wallet */ }
  }, []);
  useEffect(() => { void refreshWallet(); }, [refreshWallet]);
  useEffect(() => { void social.predictions().then((b) => setMarkets(b.markets)).catch(() => {}); }, [social]);

  const toggleWatch = (sym: string) => setWatch((w) => {
    const n = new Set(w); if (n.has(sym)) n.delete(sym); else n.add(sym);
    try { localStorage.setItem(WATCH_KEY, JSON.stringify([...n])); } catch { /* ignore */ }
    return n;
  });

  const basis = useMemo(() => ledger(fills), [fills]);
  const price = (sym: string) => rows?.find((r) => r.token.symbol === sym)?.price ?? 0;
  const holdings = Object.entries(held).map(([sym, q]) => ({ sym, q, value: q * price(sym), b: basis.get(sym) }))
    .sort((a, b) => b.value - a.value);
  const total = holdings.reduce((s, h) => s + h.value, 0);
  // Profit/loss on coins bought here: realized on sales plus unrealized on what's still held.
  const pl = [...basis.values()].reduce((s, b) => s + b.realized + unrealized(b, price(b.symbol), held[b.symbol] ?? 0), 0);

  const shown = useMemo(() => {
    if (!rows) return [];
    const list = rows.filter((r) => view === 'all' || (view === 'watch' ? watch.has(r.token.symbol) : (held[r.token.symbol] ?? 0) > 0));
    return [...list].sort((a, b) => (sort === 'volume' ? b.volume24h - a.volume24h
      : sort === 'change' ? (b.change24h ?? -Infinity) - (a.change24h ?? -Infinity)
        : (b.marketCap ?? 0) - (a.marketCap ?? 0)));
  }, [rows, view, sort, watch, held]);

  const row = open ? rows?.find((r) => r.token.symbol === open) : null;
  if (row) {
    return <TokenPage row={row} watched={watch.has(row.token.symbol)} onWatch={() => toggleWatch(row.token.symbol)} onBack={() => setOpen(null)}
      held={held[row.token.symbol] ?? 0} basis={basis.get(row.token.symbol)} markets={markets} toast={toast} onSwapped={() => { void refreshWallet(); void load(); }} />;
  }

  return (
    <div className="cx">
      <div className="fx-panel cx-head">
        <div className="fx-kicker">Crypto · Base · real money</div>
        <h2 style={{ margin: '4px 0 6px' }}>Trade tokens like stocks</h2>
        <p className="cx-sub">Prices and charts for tokens on Base. Buy and sell from your own wallet: Collective never holds your money. Swaps are final and prices move fast; you can lose money. Not advice.</p>
        {account ? (
          <div className="cx-total" data-test="portfolio-total">
            <div><b>${usd(total)}</b><span>in your wallet on Base</span></div>
            <div><b className={pl >= 0 ? 'up' : 'down'}>{signedUsd(pl)}</b><span>profit/loss on coins bought here</span></div>
          </div>
        ) : provider() ? <p className="cx-sub">Connect your wallet on any token&rsquo;s page to see your portfolio here.</p> : null}
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
          {(['all', 'watch', 'mine'] as View[]).map((v) => <button key={v} className={`fx-chip ${view === v ? 'on' : ''}`} onClick={() => setView(v)}>{v === 'all' ? 'All' : v === 'watch' ? '★ Watchlist' : '💼 Your coins'}</button>)}
          <span style={{ flex: 1 }} />
          <select className="cx-sort" aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="volume">Most traded</option><option value="change">Biggest gainers</option><option value="cap">Market cap</option>
          </select>
        </div>
      </div>
      {err ? <div className="fx-panel cx-sub">{err}</div> : null}
      <div className="fx-panel cx-list" data-test="markets">
        {!rows ? <p className="cx-sub">Loading prices…</p> : !shown.length ? <p className="cx-sub">{view === 'watch' ? 'Star tokens to follow them here.' : view === 'mine' ? 'No tokens from this list in your wallet yet.' : 'No prices right now.'}</p> : null}
        {shown.map((r) => (
          <div key={r.token.symbol} className="cx-row" data-test="market-row">
            <button className={`cx-star ${watch.has(r.token.symbol) ? 'on' : ''}`} aria-label={`Watch ${r.token.symbol}`} onClick={() => toggleWatch(r.token.symbol)}>★</button>
            <button className="cx-main" onClick={() => setOpen(r.token.symbol)}>
              <span className="cx-sym"><b>{r.token.symbol}</b><small>{r.token.name}</small></span>
              <span className="cx-vol"><small>Vol {big(r.volume24h)}</small><small>Cap {big(r.marketCap)}</small></span>
              <span className="cx-px"><b>{fmtPrice(r.price)}</b>{r.change24h !== null ? <small className={r.change24h >= 0 ? 'up' : 'down'}>{pct(r.change24h)}</small> : <small>{STABLES.has(r.token.symbol) ? 'stable' : '—'}</small>}</span>
            </button>
          </div>
        ))}
        <p className="cx-fine">Prices: GeckoTerminal, refreshed every minute. 24-hour change from each token&rsquo;s busiest pool. Cap is the market cap on Base: for ETH and cbBTC that&rsquo;s only the part on Base, not the whole coin.</p>
      </div>
    </div>
  );
}

function TokenPage({ row, watched, onWatch, onBack, held, basis, markets, toast, onSwapped }: {
  row: MarketRow; watched: boolean; onWatch: () => void; onBack: () => void; held: number; basis?: Basis; markets: Market[]; toast: (s: string) => void; onSwapped: () => void;
}) {
  const t = row.token;
  const [range, setRange] = useState<Range>('1D');
  const [candles, setCandles] = useState<Candle[] | null>(null);
  const [cErr, setCErr] = useState<string | null>(null);
  const [side, setSide] = useState<'buy' | 'sell' | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!row.pool) { setCandles([]); return; }
    let live = true; setCandles(null);
    fetchCandles(row.pool, t, range).then((c) => { if (live) { setCandles(c); setCErr(null); } })
      .catch((e) => { if (live) { setCErr(errText(e)); setTimeout(() => { if (live) setTries((n) => n + 1); }, 10000); } });
    return () => { live = false; };
  }, [row.pool, t, range, tries]);
  const ch = candles ? rangeChange(candles) : null;
  const words = (ALIASES[t.symbol] ?? [t.symbol.toLowerCase(), t.name.toLowerCase()]);
  const related = markets.filter((m) => !m.outcome && m.prediction.closes > Date.now() / 1000
    && words.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(m.prediction.q))).slice(0, 3);
  const value = held * row.price;
  const un = basis ? unrealized(basis, row.price, held) : 0;
  const quote = t.symbol === 'USDC' ? 'ETH' : 'USDC';

  return (
    <div className="cx">
      <div className="fx-panel cx-token" data-test="token">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <button className="ig-link inline" onClick={onBack}>← All tokens</button>
          <button className={`cx-star ${watched ? 'on' : ''}`} aria-label={`Watch ${t.symbol}`} onClick={onWatch}>★</button>
        </div>
        <div className="cx-title"><b>{t.symbol}</b><span>{t.name} · Base</span></div>
        <div className="cx-price"><b data-test="price">{fmtPrice(row.price)}</b>{ch !== null ? <span className={ch >= 0 ? 'up' : 'down'}>{pct(ch)} {range === '1D' ? 'today' : `in ${range === '1W' ? 'a week' : range === '1M' ? 'a month' : 'a year'}`}</span> : null}</div>
        {cErr ? <p className="cx-sub">{cErr}</p> : <CandleChart candles={candles} />}
        <div className="row" style={{ gap: 6 }}>
          {(Object.keys(RANGES) as Range[]).map((r) => <button key={r} className={`fx-chip ${range === r ? 'on' : ''}`} onClick={() => setRange(r)}>{r}</button>)}
        </div>
        <div className="cx-stats">
          <div><span>24h volume</span><b>{big(row.volume24h)}</b></div>
          <div><span>Market cap on Base</span><b>{big(row.marketCap)}</b></div>
          <div><span>Pool liquidity</span><b>{big(row.liquidity)}</b></div>
          <div><span>24h change</span><b className={(row.change24h ?? 0) >= 0 ? 'up' : 'down'}>{pct(row.change24h) || '—'}</b></div>
        </div>
        {held > 0 ? (
          <div className="cx-pos" data-test="position">
            <div><span>You hold</span><b>{qty(held)} {t.symbol}</b></div>
            <div><span>Worth now</span><b>${usd(value)}</b></div>
            {basis && basis.qty > 0 ? <div><span>Average cost (bought here)</span><b>{fmtPrice(basis.cost / basis.qty)}</b></div> : null}
            {basis ? <div><span>Profit/loss</span><b className={un + basis.realized >= 0 ? 'up' : 'down'}>{signedUsd(un + basis.realized)}</b></div> : null}
          </div>
        ) : null}
        {(row.liquidity ?? 0) < 100_000 && row.liquidity !== null ? <div className="sw-warn">Thin market: under $100K in its main pool, so trades can move the price a lot.</div> : null}
        <div className="cx-trade">
          <button className="pr-yes" onClick={() => setSide(side === 'buy' ? null : 'buy')}>Buy {t.symbol}</button>
          <button className="pr-no" onClick={() => setSide(side === 'sell' ? null : 'sell')}>Sell {t.symbol}</button>
        </div>
        {side ? <SwapView key={side} embedded toast={toast} initialFrom={side === 'buy' ? quote : t.symbol} initialTo={side === 'buy' ? t.symbol : quote} onSwapped={onSwapped} /> : null}
      </div>
      {related.length ? (
        <div className="fx-panel cx-crowd">
          <div className="fx-kicker">What the crowd thinks · Predict (points only)</div>
          {related.map((m) => (
            <a key={m.event.id} className="cx-q" href={`/community/?predict=${m.event.id}`}>
              <span>{m.prediction.q}</span><b>{Math.round(yesChance(m))}% yes</b>
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A candlestick chart: green when a period closed up, red when down. Hover for open/high/low/close. */
export function CandleChart({ candles }: { candles: Candle[] | null }) {
  const [hover, setHover] = useState<number | null>(null);
  if (!candles) return <div className="cx-chart cx-sub">Loading chart…</div>;
  if (candles.length < 2) return <div className="cx-chart cx-sub">No chart data.</div>;
  const W = 600, H = 220, P = 6;
  const hi = Math.max(...candles.map((c) => c.h)), lo = Math.min(...candles.map((c) => c.l));
  const y = (v: number) => P + ((hi - v) / (hi - lo || 1)) * (H - 2 * P);
  const step = W / candles.length, bw = Math.max(1, step * 0.6);
  const h = hover !== null ? candles[hover] : candles[candles.length - 1];
  return (
    <div className="cx-chart">
      <div className="cx-ohlc">
        {new Date(h.t * 1000).toLocaleString('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · O {fmtPrice(h.o)} · H {fmtPrice(h.h)} · L {fmtPrice(h.l)} · C {fmtPrice(h.c)}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Price chart"
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.min(candles.length - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * candles.length)))); }}
        onMouseLeave={() => setHover(null)}>
        {candles.map((c, i) => {
          const x = i * step + step / 2, up = c.c >= c.o;
          return (
            <g key={c.t} className={up ? 'up' : 'down'}>
              <line x1={x} x2={x} y1={y(c.h)} y2={y(c.l)} vectorEffect="non-scaling-stroke" />
              <rect x={x - bw / 2} width={bw} y={y(Math.max(c.o, c.c))} height={Math.max(1, Math.abs(y(c.o) - y(c.c)))} />
            </g>
          );
        })}
        {hover !== null ? <line className="cross" x1={hover * step + step / 2} x2={hover * step + step / 2} y1={0} y2={H} vectorEffect="non-scaling-stroke" /> : null}
      </svg>
      <div className="cx-axis"><span>High {fmtPrice(hi)}</span><span>Low {fmtPrice(lo)}</span></div>
    </div>
  );
}
