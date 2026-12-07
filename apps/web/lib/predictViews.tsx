'use client';
// Predict: yes/no questions people stake points on. Points only — a game
// score that can't be bought, sold, cashed out or sent. The odds, balances
// and leaderboard are worked out in this browser from the signed events
// every relay serves (@core/predict), so no server keeps the score.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Board, Holding, Market, Outcome, PredictCategory, Side } from '@core/predict';
import {
  DAILY_BONUS, DEFAULT_LIQUIDITY, MAX_BET, PREDICT_CATEGORIES, PREDICT_LABELS, START, lmsrPrice, portfolio, potentialPayout, proceedsFor, sharesFor, title, total, yesChance,
} from '@core/predict';
import type { SocialClient } from '@core/socialClient';
import { Avatar, Modal, ago, errText, nameOf, useInterval } from './communityUi';
import { shareLink } from './share';

const CAT_ICON: Record<PredictCategory, string> = { crypto: '₿', sports: '🏏', world: '🌍', tech: '💻', culture: '🎬', fun: '🎲' };
type Filter = 'open' | 'answered' | 'mine' | 'portfolio';

const pts = (n: number) => `${n.toLocaleString('en', { maximumFractionDigits: n !== 0 && Math.abs(n) < 10 ? 2 : 0 })} pt${n === 1 ? '' : 's'}`;
const num = (n: number, d = 1) => n.toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d });
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${pts(Math.abs(n))}`;
const M = 1e6;
/** Accept a fill up to 2% worse than the preview (someone else may trade first). */
const SLIPPAGE = 0.98;
function until(t: number) {
  const s = t - Math.floor(Date.now() / 1000);
  if (s <= 0) return 'closed';
  if (s < 3600) return `closes in ${Math.ceil(s / 60)} min`;
  if (s < 86400) return `closes in ${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `closes in ${Math.floor(s / 86400)} d`;
}
export const predictUrl = (id: string) => `${window.location.origin}/community/?predict=${id}`;

export function PredictView({ social, onPerson, toast }: { social: SocialClient; onPerson: (k: string) => void; toast: (s: string) => void }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [cat, setCat] = useState<PredictCategory | undefined>();
  const [filter, setFilter] = useState<Filter>('open');
  const [betting, setBetting] = useState<{ m: Market; side: Side } | null>(null);
  // The market is looked up by id on every render, so the trade preview uses
  // the latest prices; opening the box also refetches them.
  const [trading, setTradingState] = useState<{ id: string; side: Side; mode: 'buy' | 'sell' } | null>(null);
  const setTrading = (t: { m: Market; side: Side; mode: 'buy' | 'sell' } | null) => {
    setTradingState(t && { id: t.m.event.id, side: t.side, mode: t.mode });
    if (t) { setFresh(false); void load().then(() => setFresh(true)); }
  };
  const [fresh, setFresh] = useState(false);
  const tradingMarket = trading && board?.markets.find((x) => x.event.id === trading.id);
  const [answering, setAnswering] = useState<Market | null>(null);
  const [asking, setAsking] = useState(false);
  const [focus] = useState(() => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('predict')));
  const load = useCallback(async () => {
    try { setBoard(await social.predictions()); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [social]);
  useEffect(() => { void load(); }, [load]);
  useInterval(load, 15000);

  const now = Math.floor(Date.now() / 1000);
  const me = board?.players.get(social.me);
  const rank = board ? board.ranking.findIndex((p) => p.pubkey === social.me) + 1 : 0;
  const shown = useMemo(() => {
    if (!board) return [];
    const list = board.markets.filter((m) => (!cat || m.category === cat) && (
      filter === 'open' ? !m.outcome && m.prediction.closes > now
        : filter === 'answered' ? !!m.outcome
          : m.event.pubkey === social.me || m.bets.some((b) => b.event.pubkey === social.me) || m.positions.has(social.me)));
    list.sort((a, b) => (a.event.id === focus ? -1 : b.event.id === focus ? 1 : 0)
      || (filter === 'open' ? a.prediction.closes - b.prediction.closes : b.event.created_at - a.event.created_at));
    return list;
  }, [board, cat, filter, now, social.me, focus]);
  // Questions of mine that closed and still need an answer.
  const toAnswer = board?.markets.filter((m) => m.event.pubkey === social.me && !m.outcome && m.prediction.closes <= now) ?? [];

  return (
    <div className="fx-feed">
      <div className="fx-panel fx-edge pr-hero" style={{ padding: 18 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <div className="fx-kicker">Predict · points only{board ? ` · ${board.season.label}` : ''}</div>
            <div style={{ fontSize: 22, fontWeight: 800, marginTop: 6 }}>Call it before everyone else</div>
          </div>
          <button className="fx-btn" onClick={() => setAsking(true)}>+ Ask a question</button>
        </div>
        <div className="pr-stats">
          <div><b data-test="my-points">{Math.floor(me ? total(me) : START).toLocaleString('en')}</b><span>points{me && me.locked + me.holdings >= 1 ? ` · ${Math.floor(me.locked + me.holdings).toLocaleString('en')} in play` : ''}</span></div>
          <div><b>{rank ? `#${rank}` : '–'}</b><span>{rank && me?.wins && title(rank) ? title(rank) : 'rank'}</span></div>
          <div><b>{me?.streak ?? 0}🔥</b><span>day streak</span></div>
          <div><b>{me ? `${me.wins}–${me.losses}` : '0–0'}</b><span>won–lost</span></div>
        </div>
        {me?.badges.length ? <div className="row" style={{ gap: 6, marginTop: 10 }}>{me.badges.map((b) => <span key={b} className="fx-chip on">🏅 {b}</span>)}</div> : null}
        <p style={{ color: 'var(--fx-faint)', fontSize: 12.5, margin: '12px 0 0' }}>
          Everyone starts each month with {START.toLocaleString('en')} points, plus {DAILY_BONUS} on the first call of each day. Buy YES or NO shares: the price is the chance the crowd gives it, each right share pays 1 point, and you can sell any time before it closes.
          Points are a game score: they can’t be bought, sold, cashed out or sent, and no money is involved.
        </p>
        <div className="row" style={{ marginTop: 12, gap: 8 }}>
          {(['open', 'answered', 'mine', 'portfolio'] as Filter[]).map((f) => (
            <button key={f} className={`fx-chip ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>{f === 'open' ? 'Open' : f === 'answered' ? 'Answered' : f === 'mine' ? 'Mine' : '💼 Portfolio'}</button>
          ))}
          <span style={{ width: 8 }} />
          <button className={`fx-chip ${!cat ? 'on' : ''}`} onClick={() => setCat(undefined)}>All</button>
          {PREDICT_CATEGORIES.map((c) => <button key={c} className={`fx-chip ${cat === c ? 'on' : ''}`} onClick={() => setCat(c)}>{CAT_ICON[c]} {PREDICT_LABELS[c]}</button>)}
        </div>
      </div>

      {toAnswer.map((m) => (
        <div key={m.event.id} className="fx-panel" style={{ padding: 14, borderColor: 'var(--ig-blue)' }}>
          <b>Your question closed:</b> “{m.prediction.q}” — {m.bettors} {m.bettors === 1 ? 'person is' : 'people are'} waiting for the answer.
          <div><button className="fx-btn small" style={{ marginTop: 8 }} onClick={() => setAnswering(m)}>Answer it</button></div>
        </div>
      ))}

      {err ? <div className="ig-empty" style={{ color: '#ed4956' }}>Couldn’t load predictions: {err}. A relay that was asleep takes about a minute to wake up. <button className="ig-link inline" onClick={() => void load()}>Retry</button></div> : null}
      {board === null ? (err ? null : <div className="fx-panel" style={{ padding: 20, color: 'var(--fx-faint)' }}>Loading questions from relays…</div>)
        : filter === 'portfolio' ? <PortfolioView board={board} social={social} now={now} onTrade={(m, side) => setTrading({ m, side, mode: 'sell' })} onOpen={(m) => { setFilter(m.outcome ? 'answered' : 'open'); setCat(undefined); }} />
        : shown.length === 0 ? <div className="fx-panel" style={{ padding: 28, textAlign: 'center', color: 'var(--fx-muted)' }}>{filter === 'open' ? 'No open questions here. Ask one!' : 'Nothing here yet.'}</div>
          : shown.map((m) => <MarketCard key={m.event.id} m={m} social={social} now={now} focus={m.event.id === focus} onPerson={onPerson} onBet={(side) => setBetting({ m, side })} onTrade={(side, mode) => setTrading({ m, side, mode })} onAnswer={() => setAnswering(m)} toast={toast} />)}

      {board && board.ranking.length ? <Leaderboard board={board} social={social} onPerson={onPerson} /> : null}

      {betting && board ? <BetModal m={betting.m} side={betting.side} available={me ? me.balance + (me.days.has(Math.floor(now / 86400)) ? 0 : DAILY_BONUS) : START + DAILY_BONUS} social={social} onClose={() => setBetting(null)} onDone={() => { setBetting(null); void load(); }} toast={toast} /> : null}
      {trading && tradingMarket ? <TradeModal m={tradingMarket} side={trading.side} mode={trading.mode} ready={fresh} cash={me ? me.balance + (me.days.has(Math.floor(now / 86400)) ? 0 : DAILY_BONUS) : START + DAILY_BONUS} social={social} onClose={() => setTrading(null)} onDone={() => { setTrading(null); void load(); }} toast={toast} /> : null}
      {answering ? <AnswerModal m={answering} social={social} onClose={() => setAnswering(null)} onDone={() => { setAnswering(null); void load(); }} toast={toast} /> : null}
      {asking ? <AskModal social={social} onClose={() => setAsking(false)} onDone={() => { setAsking(false); setFilter('open'); void load(); }} toast={toast} /> : null}
    </div>
  );
}

function MarketCard({ m, social, now, focus, onPerson, onBet, onTrade, onAnswer, toast }: {
  m: Market; social: SocialClient; now: number; focus: boolean; onPerson: (k: string) => void; onBet: (s: Side) => void;
  onTrade: (s: Side, mode: 'buy' | 'sell') => void; onAnswer: () => void; toast: (s: string) => void;
}) {
  const author = social.author(m.event.pubkey);
  const chance = yesChance(m);
  const open = !m.outcome && m.prediction.closes > now;
  const amm = m.kind === 'lmsr';
  const mine = m.bets.filter((b) => b.event.pubkey === social.me && b.counted);
  const myStake = mine.reduce((s, b) => s + b.points, 0);
  const myPayout = mine.reduce((s, b) => s + (b.payout ?? 0), 0);
  const pos = m.positions.get(social.me);
  const held = pos ? { yes: pos.yes / M, no: pos.no / M, worth: (pos.yes * m.price + pos.no * (1 - m.price)) / M, net: (pos.received + (pos.payout ?? 0) - pos.spent) / M } : null;
  const [rule, setRule] = useState(false);
  return (
    <div className={`fx-panel pr-card ${focus ? 'focus' : ''}`} data-test="market">
      <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
        <button onClick={() => onPerson(m.event.pubkey)} style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }} aria-label={nameOf(author)}><Avatar a={author} size={28} /></button>
        <span style={{ fontSize: 13, color: 'var(--fx-faint)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <b style={{ color: 'var(--fx-text)' }}>{nameOf(author)}</b>{author.profile?.bot ? <span className="pr-bot">BOT</span> : null} · {CAT_ICON[m.category]} {PREDICT_LABELS[m.category]} · {ago(m.event.created_at)}
        </span>
      </div>
      <div className="pr-q">{m.prediction.q}</div>
      {amm ? <PriceChart m={m} now={now} /> : <div className="pr-bar" aria-label={`${chance}% yes`}><span style={{ width: `${chance}%` }} /></div>}
      <div className="row" style={{ justifyContent: 'space-between', fontSize: 13, color: 'var(--fx-faint)', marginTop: 6 }}>
        <span><b style={{ color: 'var(--pr-yes)' }}>{chance}% yes</b> · {amm ? `${pts(Math.round(m.volume))} traded` : `${pts(m.yes + m.no)} in the pool`} · {m.bettors} {amm ? (m.bettors === 1 ? 'trader' : 'traders') : (m.bettors === 1 ? 'caller' : 'callers')}</span>
        <span>{m.outcome ? `answered ${ago(m.answer!.created_at)}` : until(m.prediction.closes)}</span>
      </div>
      {m.outcome ? (
        <div className={`pr-outcome ${m.outcome}`}>
          {m.outcome === 'void' ? (amm ? 'Void: what everyone put in is refunded' : 'Void: every stake refunded') : `Answer: ${m.outcome.toUpperCase()}`}
          {m.answer?.content ? <span> — {m.answer.content}</span> : null}
          {myStake ? <div style={{ marginTop: 4 }}>You staked {pts(myStake)} and got back {pts(myPayout)} ({myPayout - myStake >= 0 ? '+' : ''}{(myPayout - myStake).toLocaleString('en')}).</div> : null}
          {held ? <div style={{ marginTop: 4 }}>Your result: {signed(held.net)}.</div> : null}
        </div>
      ) : open ? (
        amm ? (
          <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: 'nowrap' }}>
            <button className="pr-yes" onClick={() => onTrade('yes', 'buy')}>Buy YES · {Math.round(m.price * 100)}%</button>
            <button className="pr-no" onClick={() => onTrade('no', 'buy')}>Buy NO · {100 - Math.round(m.price * 100)}%</button>
          </div>
        ) : (
          <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: 'nowrap' }}>
            <button className="pr-yes" onClick={() => onBet('yes')}>Yes · {potentialPayout(m, 'yes', 100)} per 100</button>
            <button className="pr-no" onClick={() => onBet('no')}>No · {potentialPayout(m, 'no', 100)} per 100</button>
          </div>
        )
      ) : m.event.pubkey === social.me ? (
        <button className="fx-btn small" style={{ marginTop: 10 }} onClick={onAnswer}>Answer it</button>
      ) : <div style={{ marginTop: 10, color: 'var(--fx-faint)', fontSize: 13 }}>Closed. Waiting for {nameOf(author)} to answer.</div>}
      {myStake && !m.outcome ? <div style={{ marginTop: 8, fontSize: 13 }}>Your calls: {mine.map((b) => `${b.side.toUpperCase()} ${b.points}`).join(', ')}</div> : null}
      {held && !m.outcome && (held.yes > 0 || held.no > 0) ? (
        <div className="pr-held" data-test="held">
          <span>You hold {held.yes > 0 ? `${num(held.yes)} YES` : ''}{held.yes > 0 && held.no > 0 ? ' and ' : ''}{held.no > 0 ? `${num(held.no)} NO` : ''} · worth about {pts(Math.round(held.worth))}</span>
          {open ? (
            <span className="row" style={{ gap: 8 }}>
              {held.yes > 0 ? <button className="ig-link inline" onClick={() => onTrade('yes', 'sell')}>Sell YES</button> : null}
              {held.no > 0 ? <button className="ig-link inline" onClick={() => onTrade('no', 'sell')}>Sell NO</button> : null}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="row" style={{ gap: 14, marginTop: 8, fontSize: 12.5 }}>
        <button className="ig-link inline" onClick={() => setRule((x) => !x)}>{rule ? 'Hide the rule' : 'How it’s decided'}</button>
        <button className="ig-link inline" onClick={async () => { const msg = await shareLink(predictUrl(m.event.id), m.prediction.q); if (msg) toast(msg); }}>Share</button>
      </div>
      {rule ? <p style={{ fontSize: 13, color: 'var(--fx-muted)', margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{m.prediction.rule}<br />{amm ? 'Trading' : 'Bets'} close {new Date(m.prediction.closes * 1000).toLocaleString()}. Only the person who asked can answer it.{amm ? ` Market maker liquidity: ${m.prediction.b}.` : ''}</p> : null}
    </div>
  );
}

/** The YES price over time, from the trades replayed in this browser. */
function PriceChart({ m, now }: { m: Market; now: number }) {
  const W = 600, H = 64;
  const t0 = m.event.created_at;
  const t1 = Math.max(t0 + 60, Math.min(now, m.prediction.closes), m.history[m.history.length - 1].t);
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W;
  const y = (p: number) => 4 + (1 - p) * (H - 8);
  // A step line: the price holds until the next trade.
  let d = `M0 ${y(m.history[0].p).toFixed(1)}`;
  for (const h of m.history.slice(1)) d += ` H${x(h.t).toFixed(1)} V${y(h.p).toFixed(1)}`;
  d += ` H${W}`;
  return (
    <svg className="pr-chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Chance of yes over time, now ${Math.round(m.price * 100)}%`}>
      <line x1="0" x2={W} y1={y(0.5)} y2={y(0.5)} className="mid" />
      <path d={`${d} V${H} H0 Z`} className="area" />
      <path d={d} className="line" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function TradeModal({ m, side, mode, ready, cash, social, onClose, onDone, toast }: {
  m: Market; side: Side; mode: 'buy' | 'sell'; ready: boolean; cash: number; social: SocialClient; onClose: () => void; onDone: () => void; toast: (s: string) => void;
}) {
  const b = m.prediction.b!;
  const held = (m.positions.get(social.me)?.[side] ?? 0) / M;
  const maxSpend = Math.max(0, Math.min(MAX_BET, Math.floor(cash)));
  const [amount, setAmount] = useState(mode === 'buy' ? Math.min(100, maxSpend) : Math.floor(held * 10) / 10);
  const [busy, setBusy] = useState(false);
  const priceNow = side === 'yes' ? m.price : 1 - m.price;
  let preview: { shares: number; points: number; after: number } | null = null;
  let problem: string | null = null;
  if (mode === 'buy') {
    if (!Number.isInteger(amount) || amount < 1) problem = maxSpend ? `Spend 1 to ${maxSpend} points.` : 'You have no points to spend. Come back tomorrow for your daily points.';
    else if (amount > maxSpend) problem = `You have ${pts(maxSpend)} to spend.`;
    else {
      const got = sharesFor(b, m.qYes, m.qNo, side, amount * M);
      const [y, n] = side === 'yes' ? [m.qYes + got, m.qNo] : [m.qYes, m.qNo + got];
      preview = { shares: got / M, points: amount, after: lmsrPrice(b, y / M, n / M) };
    }
  } else {
    const sh = Math.floor(amount * M);
    if (!(sh >= 1)) problem = 'Choose how many shares to sell.';
    else if (sh > held * M + 0.5) problem = `You hold ${num(held, 2)} ${side.toUpperCase()} shares.`;
    else {
      const got = proceedsFor(b, m.qYes, m.qNo, side, Math.min(sh, Math.round(held * M)));
      const [y, n] = side === 'yes' ? [m.qYes - sh, m.qNo] : [m.qYes, m.qNo - sh];
      preview = { shares: sh / M, points: got / M, after: lmsrPrice(b, y / M, n / M) };
    }
  }
  const S = side.toUpperCase();
  return (
    <Modal title={`${mode === 'buy' ? 'Buy' : 'Sell'} ${S} shares`} onClose={onClose}>
      <p style={{ marginTop: 0, fontWeight: 600 }}>{m.prediction.q}</p>
      <p style={{ fontSize: 13, color: 'var(--fx-muted)', marginTop: 0 }}>{S} now costs about {num(priceNow, 2)} points a share ({Math.round(priceNow * 100)}% chance). Each {S} share pays 1 point if the answer is {S}.</p>
      <label>{mode === 'buy' ? `Points to spend (you have ${pts(maxSpend)})` : `Shares to sell (you hold ${num(held, 2)})`}</label>
      <input type="number" min={mode === 'buy' ? 1 : 0} step={mode === 'buy' ? 1 : 0.1} value={amount || ''} aria-label={mode === 'buy' ? 'Points' : 'Shares'}
        onChange={(e) => setAmount(mode === 'buy' ? Math.floor(Number(e.target.value)) : Number(e.target.value))} />
      <div className="row" style={{ gap: 6, marginTop: 8 }}>
        {mode === 'buy'
          ? <>{[25, 50, 100, 250].filter((n) => n <= maxSpend).map((n) => <button key={n} className="fx-chip" onClick={() => setAmount(n)}>{n}</button>)}{maxSpend ? <button className="fx-chip" onClick={() => setAmount(maxSpend)}>All ({maxSpend})</button> : null}</>
          : <>{[0.25, 0.5].map((f) => <button key={f} className="fx-chip" onClick={() => setAmount(Math.floor(held * f * 1e6) / 1e6)}>{f * 100}%</button>)}<button className="fx-chip" onClick={() => setAmount(held)}>All</button></>}
      </div>
      {preview ? (
        <div className="pr-preview" data-test="preview">
          {mode === 'buy' ? (
            <>
              <div><span>You get</span><b>{num(preview.shares, 2)} {S} shares</b></div>
              <div><span>Average price</span><b>{num(preview.points / preview.shares, 3)} a share</b></div>
              <div><span>If {S} is right</span><b>{pts(Math.floor(preview.shares * 100) / 100)} ({signed(Math.floor((preview.shares - preview.points) * 100) / 100)})</b></div>
            </>
          ) : (
            <div><span>You get</span><b>{pts(Math.floor(preview.points * 100) / 100)}</b></div>
          )}
          <div><span>Chance of YES after</span><b>{Math.round(preview.after * 100)}%</b></div>
        </div>
      ) : <p style={{ color: 'var(--fx-muted)', fontSize: 14 }}>{problem}</p>}
      <p style={{ fontSize: 12.5, color: 'var(--fx-faint)' }}>Trades are signed and public and can’t be undone. If others trade first and the price moves more than 2% against you, yours doesn’t count. Points only: no money.</p>
      <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
        <button className="fx-btn small ghost" onClick={onClose}>Cancel</button>
        <button className="fx-btn small" disabled={!preview || busy || !ready} onClick={async () => {
          if (!preview) return;
          setBusy(true);
          try {
            if (mode === 'buy') await social.buyShares(m.event.id, side, amount, Math.floor(preview.shares * M * SLIPPAGE));
            else await social.sellShares(m.event.id, side, Math.min(Math.floor(amount * M), Math.round(held * M)), Math.floor(preview.points * M * SLIPPAGE));
            toast(mode === 'buy' ? `Bought ${num(preview.shares, 2)} ${S}` : `Sold for ${pts(Math.floor(preview.points))}`);
            onDone();
          } catch (e) { toast(errText(e)); setBusy(false); }
        }}>{busy ? 'Signing…' : !ready ? 'Getting prices…' : mode === 'buy' ? `Buy ${S} · ${pts(amount || 0)}` : `Sell ${num(preview?.shares ?? 0, 2)} ${S}`}</button>
      </div>
    </Modal>
  );
}

function PortfolioView({ board, social, now, onTrade, onOpen }: {
  board: Board; social: SocialClient; now: number; onTrade: (m: Market, side: Side) => void; onOpen: (m: Market) => void;
}) {
  const rows: Holding[] = portfolio(board, social.me, now);
  const me = board.players.get(social.me);
  const openValue = rows.filter((r) => r.status !== 'answered').reduce((s, r) => s + r.value, 0);
  const openPnl = rows.filter((r) => r.status !== 'answered').reduce((s, r) => s + r.pnl, 0);
  const done = rows.filter((r) => r.status === 'answered').reduce((s, r) => s + r.pnl, 0);
  return (
    <div className="fx-panel" style={{ padding: 16 }} data-test="portfolio">
      <div className="fx-kicker">Portfolio · {board.season.label}</div>
      <div className="pr-stats" style={{ gridTemplateColumns: 'repeat(3,1fr)' }}>
        <div><b>{Math.floor(me?.balance ?? START).toLocaleString('en')}</b><span>points to spend</span></div>
        <div><b>{Math.floor(openValue).toLocaleString('en')}</b><span>shares worth now ({signed(Math.round(openPnl))})</span></div>
        <div><b>{signed(Math.round(done))}</b><span>won or lost on answered</span></div>
      </div>
      {rows.length === 0 ? <p style={{ color: 'var(--fx-muted)' }}>No shares yet. Buy YES or NO on an open question and it shows up here.</p> : (
        <div className="pr-pf">
          {rows.map((r) => (
            <div key={r.market.event.id} className="pr-pf-row">
              <button className="q" onClick={() => onOpen(r.market)}>{r.market.prediction.q}</button>
              <div className="meta">
                <span>{r.yes > 0 ? `${num(r.yes)} YES` : ''}{r.yes > 0 && r.no > 0 ? ' · ' : ''}{r.no > 0 ? `${num(r.no)} NO` : ''}{r.yes === 0 && r.no === 0 ? 'sold' : ''}</span>
                <span>in {pts(Math.round(r.spent))}{r.received ? ` · out ${pts(Math.round(r.received))}` : ''}</span>
                <span>{r.status === 'answered' ? (r.market.outcome === 'void' ? 'void' : `answer ${r.market.outcome!.toUpperCase()}`) : `now ${Math.round(r.market.price * 100)}% yes · worth ${pts(Math.round(r.value))}`}</span>
                <b className={r.pnl >= 0 ? 'up' : 'down'}>{signed(Math.round(r.pnl * 10) / 10)}</b>
              </div>
              {r.status === 'open' ? (
                <div className="row" style={{ gap: 10 }}>
                  {r.yes > 0 ? <button className="ig-link inline" onClick={() => onTrade(r.market, 'yes')}>Sell YES</button> : null}
                  {r.no > 0 ? <button className="ig-link inline" onClick={() => onTrade(r.market, 'no')}>Sell NO</button> : null}
                </div>
              ) : r.status === 'closed' ? <small style={{ color: 'var(--fx-faint)' }}>Closed: waiting for the answer</small> : null}
            </div>
          ))}
        </div>
      )}
      <p style={{ fontSize: 12, color: 'var(--fx-faint)', margin: '8px 0 0' }}>“Worth now” is what the shares would sell for at today’s price, roughly: selling many at once moves the price.</p>
    </div>
  );
}

function BetModal({ m, side, available, social, onClose, onDone, toast }: {
  m: Market; side: Side; available: number; social: SocialClient; onClose: () => void; onDone: () => void; toast: (s: string) => void;
}) {
  const max = Math.max(0, Math.min(MAX_BET, available));
  const [points, setPoints] = useState(Math.min(100, max));
  const [busy, setBusy] = useState(false);
  const ok = Number.isInteger(points) && points >= 1 && points <= max;
  return (
    <Modal title={`Call ${side.toUpperCase()}`} onClose={onClose}>
      <p style={{ marginTop: 0, fontWeight: 600 }}>{m.prediction.q}</p>
      <label>Points to stake (you have {available.toLocaleString('en')} to play)</label>
      <input type="number" min={1} max={max} value={points || ''} onChange={(e) => setPoints(Math.floor(Number(e.target.value)))} aria-label="Points" />
      <div className="row" style={{ gap: 6, marginTop: 8 }}>
        {[50, 100, 250, 500].filter((n) => n <= max).map((n) => <button key={n} className="fx-chip" onClick={() => setPoints(n)}>{n}</button>)}
        {max ? <button className="fx-chip" onClick={() => setPoints(max)}>All in ({max})</button> : null}
      </div>
      <p style={{ color: 'var(--fx-muted)', fontSize: 14 }}>
        {ok ? <>If {side.toUpperCase()} is right and the pool stays as it is, you get back <b>{pts(potentialPayout(m, side, points))}</b>. If not, you lose the {pts(points)}.</> : max ? `Stake 1 to ${max} points.` : 'You have no points left this month. Come back tomorrow for your daily points.'}
        {' '}Calls are signed and public, and can’t be taken back.
      </p>
      <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
        <button className="fx-btn small ghost" onClick={onClose}>Cancel</button>
        <button className="fx-btn small" disabled={!ok || busy} onClick={async () => {
          setBusy(true);
          try { await social.bet(m.event.id, side, points); toast(`Called ${side.toUpperCase()} with ${pts(points)}`); onDone(); } catch (e) { toast(errText(e)); setBusy(false); }
        }}>{busy ? 'Signing…' : `Call ${side.toUpperCase()} · ${pts(points || 0)}`}</button>
      </div>
    </Modal>
  );
}

function AnswerModal({ m, social, onClose, onDone, toast }: { m: Market; social: SocialClient; onClose: () => void; onDone: () => void; toast: (s: string) => void }) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [evidence, setEvidence] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Answer your question" onClose={onClose}>
      <p style={{ marginTop: 0, fontWeight: 600 }}>{m.prediction.q}</p>
      <p style={{ fontSize: 13, color: 'var(--fx-muted)' }}>Your rule: {m.prediction.rule}</p>
      <div className="row" style={{ gap: 8 }}>
        {(['yes', 'no', 'void'] as Outcome[]).map((o) => <button key={o} className={`fx-chip ${outcome === o ? 'on' : ''}`} onClick={() => setOutcome(o)}>{o === 'void' ? 'Void (refund everyone)' : o.toUpperCase()}</button>)}
      </div>
      <label>Evidence (a source or a link)</label>
      <input value={evidence} onChange={(e) => setEvidence(e.target.value)} maxLength={500} placeholder="e.g. the final score on the league’s site" />
      <p style={{ fontSize: 13, color: 'var(--fx-faint)' }}>The first answer is final: it can’t be changed or deleted, and everyone can see it was you.</p>
      <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
        <button className="fx-btn small ghost" onClick={onClose}>Cancel</button>
        <button className="fx-btn small" disabled={!outcome || busy} onClick={async () => {
          setBusy(true);
          try { await social.answer(m.event.id, outcome!, evidence); toast('Answered'); onDone(); } catch (e) { toast(errText(e)); setBusy(false); }
        }}>Publish the answer</button>
      </div>
    </Modal>
  );
}

const local = (t: number) => { const d = new Date(t * 1000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

function AskModal({ social, onClose, onDone, toast }: { social: SocialClient; onClose: () => void; onDone: () => void; toast: (s: string) => void }) {
  const now = Math.floor(Date.now() / 1000);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState<PredictCategory>('sports');
  const [closes, setCloses] = useState(local(now + 86400));
  const [rule, setRule] = useState('');
  const [liquidity, setLiquidity] = useState(DEFAULT_LIQUIDITY);
  const [busy, setBusy] = useState(false);
  const closesAt = Math.floor(new Date(closes).getTime() / 1000);
  return (
    <Modal title="Ask a question" onClose={onClose}>
      <label>Yes/no question</label>
      <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={200} placeholder="Will India win the toss on Sunday?" />
      <label>Category</label>
      <div className="row" style={{ gap: 6 }}>{PREDICT_CATEGORIES.map((c) => <button key={c} className={`fx-chip ${category === c ? 'on' : ''}`} onClick={() => setCategory(c)}>{CAT_ICON[c]} {PREDICT_LABELS[c]}</button>)}</div>
      <label>Trading closes</label>
      <input type="datetime-local" value={closes} onChange={(e) => setCloses(e.target.value)} />
      <label>How will you decide the answer?</label>
      <input value={rule} onChange={(e) => setRule(e.target.value)} maxLength={500} placeholder="The official result on the league’s website" />
      <label>How much a trade moves the price</label>
      <div className="row" style={{ gap: 6 }}>
        {[[100, 'A lot'], [DEFAULT_LIQUIDITY, 'Normal'], [500, 'A little']].map(([v, l]) => <button key={v} className={`fx-chip ${liquidity === v ? 'on' : ''}`} onClick={() => setLiquidity(v as number)}>{l}</button>)}
      </div>
      <p style={{ fontSize: 13, color: 'var(--fx-faint)' }}>You answer it yourself after trading closes, and your answer is public and final. People will judge you by it. Points only: no money.</p>
      <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
        <button className="fx-btn small ghost" onClick={onClose}>Cancel</button>
        <button className="fx-btn small" disabled={busy || !q.trim() || !rule.trim() || !closesAt} onClick={async () => {
          setBusy(true);
          try {
            await social.ask(category, { q, rule, closes: closesAt, resolves: closesAt + 86400, market: 'lmsr', b: liquidity });
            toast('Question published'); onDone();
          } catch (e) { toast(errText(e)); setBusy(false); }
        }}>Publish</button>
      </div>
    </Modal>
  );
}

function Leaderboard({ board, social, onPerson }: { board: Board; social: SocialClient; onPerson: (k: string) => void }) {
  return (
    <div className="fx-panel" style={{ padding: 16 }}>
      <div className="fx-kicker">Leaderboard · {board.season.label}</div>
      <ol className="pr-board">
        {board.ranking.slice(0, 20).map((p, i) => {
          const a = social.author(p.pubkey);
          return (
            <li key={p.pubkey} className={p.pubkey === social.me ? 'me' : ''}>
              <span className="n">{i + 1}</span>
              <button onClick={() => onPerson(p.pubkey)}><Avatar a={a} size={30} /></button>
              <span className="who"><b>{nameOf(a)}</b>{a.profile?.bot ? <span className="pr-bot">BOT</span> : null}{p.wins && title(i + 1) ? <em> · {title(i + 1)}</em> : null}
                <small>{p.wins}–{p.losses}{p.streak ? ` · ${p.streak}🔥` : ''}{p.badges.length ? ` · ${p.badges.join(', ')}` : ''}</small></span>
              <span className="pts">{Math.floor(total(p)).toLocaleString('en')}</span>
            </li>
          );
        })}
      </ol>
      <p style={{ fontSize: 12, color: 'var(--fx-faint)', margin: '8px 0 0' }}>Worked out in this browser from the signed calls on the relays. Every browser gets the same table.</p>
    </div>
  );
}
