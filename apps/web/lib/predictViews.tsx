'use client';
// Predict: yes/no questions people stake points on. Points only — a game
// score that can't be bought, sold, cashed out or sent. The odds, balances
// and leaderboard are worked out in this browser from the signed events
// every relay serves (@core/predict), so no server keeps the score.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Board, Market, Outcome, PredictCategory, Side } from '@core/predict';
import { DAILY_BONUS, MAX_BET, PREDICT_CATEGORIES, PREDICT_LABELS, START, potentialPayout, title, yesChance } from '@core/predict';
import type { SocialClient } from '@core/socialClient';
import { Avatar, Modal, ago, errText, nameOf, useInterval } from './communityUi';
import { shareLink } from './share';

const CAT_ICON: Record<PredictCategory, string> = { crypto: '₿', sports: '🏏', world: '🌍', tech: '💻', culture: '🎬', fun: '🎲' };
type Filter = 'open' | 'answered' | 'mine';

const pts = (n: number) => `${n.toLocaleString('en')} pt${n === 1 ? '' : 's'}`;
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
          : m.event.pubkey === social.me || m.bets.some((b) => b.event.pubkey === social.me)));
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
          <div><b data-test="my-points">{(me ? me.balance + me.locked : START).toLocaleString('en')}</b><span>points{me?.locked ? ` · ${me.locked.toLocaleString('en')} in play` : ''}</span></div>
          <div><b>{rank ? `#${rank}` : '–'}</b><span>{rank && me?.wins && title(rank) ? title(rank) : 'rank'}</span></div>
          <div><b>{me?.streak ?? 0}🔥</b><span>day streak</span></div>
          <div><b>{me ? `${me.wins}–${me.losses}` : '0–0'}</b><span>won–lost</span></div>
        </div>
        {me?.badges.length ? <div className="row" style={{ gap: 6, marginTop: 10 }}>{me.badges.map((b) => <span key={b} className="fx-chip on">🏅 {b}</span>)}</div> : null}
        <p style={{ color: 'var(--fx-faint)', fontSize: 12.5, margin: '12px 0 0' }}>
          Everyone starts each month with {START.toLocaleString('en')} points, plus {DAILY_BONUS} on the first call of each day. Winners split the losing side’s points.
          Points are a game score: they can’t be bought, sold, cashed out or sent, and no money is involved.
        </p>
        <div className="row" style={{ marginTop: 12, gap: 8 }}>
          {(['open', 'answered', 'mine'] as Filter[]).map((f) => (
            <button key={f} className={`fx-chip ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>{f === 'open' ? 'Open' : f === 'answered' ? 'Answered' : 'Mine'}</button>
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
        : shown.length === 0 ? <div className="fx-panel" style={{ padding: 28, textAlign: 'center', color: 'var(--fx-muted)' }}>{filter === 'open' ? 'No open questions here. Ask one!' : 'Nothing here yet.'}</div>
          : shown.map((m) => <MarketCard key={m.event.id} m={m} social={social} now={now} focus={m.event.id === focus} onPerson={onPerson} onBet={(side) => setBetting({ m, side })} onAnswer={() => setAnswering(m)} toast={toast} />)}

      {board && board.ranking.length ? <Leaderboard board={board} social={social} onPerson={onPerson} /> : null}

      {betting && board ? <BetModal m={betting.m} side={betting.side} available={me ? me.balance + (me.days.has(Math.floor(now / 86400)) ? 0 : DAILY_BONUS) : START + DAILY_BONUS} social={social} onClose={() => setBetting(null)} onDone={() => { setBetting(null); void load(); }} toast={toast} /> : null}
      {answering ? <AnswerModal m={answering} social={social} onClose={() => setAnswering(null)} onDone={() => { setAnswering(null); void load(); }} toast={toast} /> : null}
      {asking ? <AskModal social={social} onClose={() => setAsking(false)} onDone={() => { setAsking(false); setFilter('open'); void load(); }} toast={toast} /> : null}
    </div>
  );
}

function MarketCard({ m, social, now, focus, onPerson, onBet, onAnswer, toast }: {
  m: Market; social: SocialClient; now: number; focus: boolean; onPerson: (k: string) => void; onBet: (s: Side) => void; onAnswer: () => void; toast: (s: string) => void;
}) {
  const author = social.author(m.event.pubkey);
  const chance = yesChance(m);
  const open = !m.outcome && m.prediction.closes > now;
  const mine = m.bets.filter((b) => b.event.pubkey === social.me && b.counted);
  const myStake = mine.reduce((s, b) => s + b.points, 0);
  const myPayout = mine.reduce((s, b) => s + (b.payout ?? 0), 0);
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
      <div className="pr-bar" aria-label={`${chance}% yes`}><span style={{ width: `${chance}%` }} /></div>
      <div className="row" style={{ justifyContent: 'space-between', fontSize: 13, color: 'var(--fx-faint)', marginTop: 6 }}>
        <span><b style={{ color: 'var(--pr-yes)' }}>{chance}% yes</b> · {pts(m.yes + m.no)} in the pool · {m.bettors} {m.bettors === 1 ? 'caller' : 'callers'}</span>
        <span>{m.outcome ? `answered ${ago(m.answer!.created_at)}` : until(m.prediction.closes)}</span>
      </div>
      {m.outcome ? (
        <div className={`pr-outcome ${m.outcome}`}>
          {m.outcome === 'void' ? 'Void: every stake refunded' : `Answer: ${m.outcome.toUpperCase()}`}
          {m.answer?.content ? <span> — {m.answer.content}</span> : null}
          {myStake ? <div style={{ marginTop: 4 }}>You staked {pts(myStake)} and got back {pts(myPayout)} ({myPayout - myStake >= 0 ? '+' : ''}{(myPayout - myStake).toLocaleString('en')}).</div> : null}
        </div>
      ) : open ? (
        <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: 'nowrap' }}>
          <button className="pr-yes" onClick={() => onBet('yes')}>Yes · {potentialPayout(m, 'yes', 100)} per 100</button>
          <button className="pr-no" onClick={() => onBet('no')}>No · {potentialPayout(m, 'no', 100)} per 100</button>
        </div>
      ) : m.event.pubkey === social.me ? (
        <button className="fx-btn small" style={{ marginTop: 10 }} onClick={onAnswer}>Answer it</button>
      ) : <div style={{ marginTop: 10, color: 'var(--fx-faint)', fontSize: 13 }}>Closed. Waiting for {nameOf(author)} to answer.</div>}
      {myStake && !m.outcome ? <div style={{ marginTop: 8, fontSize: 13 }}>Your calls: {mine.map((b) => `${b.side.toUpperCase()} ${b.points}`).join(', ')}</div> : null}
      <div className="row" style={{ gap: 14, marginTop: 8, fontSize: 12.5 }}>
        <button className="ig-link inline" onClick={() => setRule((x) => !x)}>{rule ? 'Hide the rule' : 'How it’s decided'}</button>
        <button className="ig-link inline" onClick={async () => { const msg = await shareLink(predictUrl(m.event.id), m.prediction.q); if (msg) toast(msg); }}>Share</button>
      </div>
      {rule ? <p style={{ fontSize: 13, color: 'var(--fx-muted)', margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{m.prediction.rule}<br />Bets close {new Date(m.prediction.closes * 1000).toLocaleString()}. Only the person who asked can answer it.</p> : null}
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
  const [busy, setBusy] = useState(false);
  const closesAt = Math.floor(new Date(closes).getTime() / 1000);
  return (
    <Modal title="Ask a question" onClose={onClose}>
      <label>Yes/no question</label>
      <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={200} placeholder="Will India win the toss on Sunday?" />
      <label>Category</label>
      <div className="row" style={{ gap: 6 }}>{PREDICT_CATEGORIES.map((c) => <button key={c} className={`fx-chip ${category === c ? 'on' : ''}`} onClick={() => setCategory(c)}>{CAT_ICON[c]} {PREDICT_LABELS[c]}</button>)}</div>
      <label>Bets close</label>
      <input type="datetime-local" value={closes} onChange={(e) => setCloses(e.target.value)} />
      <label>How will you decide the answer?</label>
      <input value={rule} onChange={(e) => setRule(e.target.value)} maxLength={500} placeholder="The official result on the league’s website" />
      <p style={{ fontSize: 13, color: 'var(--fx-faint)' }}>You answer it yourself after bets close, and your answer is public and final. People will judge you by it. Points only: no money.</p>
      <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
        <button className="fx-btn small ghost" onClick={onClose}>Cancel</button>
        <button className="fx-btn small" disabled={busy || !q.trim() || !rule.trim() || !closesAt} onClick={async () => {
          setBusy(true);
          try {
            await social.ask(category, { q, rule, closes: closesAt, resolves: closesAt + 86400 });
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
              <span className="pts">{(p.balance + p.locked).toLocaleString('en')}</span>
            </li>
          );
        })}
      </ol>
      <p style={{ fontSize: 12, color: 'var(--fx-faint)', margin: '8px 0 0' }}>Worked out in this browser from the signed calls on the relays. Every browser gets the same table.</p>
    </div>
  );
}
