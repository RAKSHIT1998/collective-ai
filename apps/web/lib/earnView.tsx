'use client';
// Earn: provide liquidity to Aerodrome's classic pools on Base from your own
// wallet and earn a share of every trade's fee. Your LP tokens (your share of
// the pool) sit in your wallet; Collective never holds funds and takes no fee
// here. Risks are spelled out before anything is signed.
import { useCallback, useEffect, useState } from 'react';
import type { PoolDef, PoolState, TxCall } from '@core/liquidity';
import {
  AERO_ROUTER, POOLS, SEL, addLiquidityCall, atLeast, balanceOfCall, claimFeesCall, ethCalls, fetchPools, loadDeposits, pairAmount,
  poolToken, recordDeposit, removeLiquidityCall, shownSymbol, sorted, underlying, vsHolding, words,
} from '@core/liquidity';
import { BASE_EXPLORER, GAS_RESERVE, allowanceData, approveData, formatUnits, parseUnits } from '@core/swap';
import { errText, useInterval } from './communityUi';
import { Eip1193, baseRead, connectOnBase, short, waitReceipt, wallet } from './evm';

const usd = (n: number) => (Number.isFinite(n) ? `$${n.toLocaleString('en', { maximumFractionDigits: n < 10 ? 2 : 0 })}` : '–');
const pct = (n: number | null) => (n === null ? '–' : `${n < 10 ? n.toFixed(1) : Math.round(n).toLocaleString('en')}%`);
const pairName = (p: PoolDef) => `${shownSymbol(p.a)} / ${shownSymbol(p.b)}`;
const num = (v: bigint, decimals: number) => Number(v) / 10 ** decimals;
const plain = (v: bigint, decimals: number) => formatUnits(v, decimals, decimals).replace(/,/g, '');
const SLIPPAGE_BPS = 50;

interface Position { lp: bigint; a: bigint; b: bigint; feeA: bigint; feeB: bigint }

/** LP balances (and fees waiting) for an account across all pools. */
async function readPositions(account: string, pools: PoolState[]): Promise<Map<string, Position>> {
  const bal = await ethCalls(POOLS.map((p) => ({ to: p.address, data: balanceOfCall(account) })));
  const held = pools.filter((_, i) => (words(bal[i] ?? '0x')[0] ?? 0n) > 0n);
  // claimFees() read as a call from the holder says what collecting would pay, without collecting.
  const fees = await ethCalls(held.map((s) => ({ from: account, to: s.def.address, data: SEL.claimFees })));
  const out = new Map<string, Position>();
  held.forEach((s, j) => {
    const lp = words(bal[pools.indexOf(s)] ?? '0x')[0];
    const u = underlying(lp, s.supply, s.ra, s.rb);
    const [f0 = 0n, f1 = 0n] = words(fees[j] ?? '0x');
    const [t0] = sorted(s.def);
    const aIs0 = t0.address.toLowerCase() === poolToken(s.def.a).address.toLowerCase();
    out.set(s.def.address, { lp, a: u.a, b: u.b, feeA: aIs0 ? f0 : f1, feeB: aIs0 ? f1 : f0 });
  });
  return out;
}

export function EarnView({ toast }: { toast: (s: string) => void }) {
  const [pools, setPools] = useState<PoolState[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [positions, setPositions] = useState<Map<string, Position>>(new Map());
  const [open, setOpen] = useState<string | null>(null);
  const p = wallet();

  const load = useCallback(async () => {
    try {
      const ps = await fetchPools();
      setPools(ps); setErr(null);
      if (account) setPositions(await readPositions(account, ps));
    } catch (e) { setErr(errText(e)); }
  }, [account]);
  useEffect(() => { void load(); }, [load]);
  useInterval(() => { void load(); }, err ? 10_000 : 60_000);
  useEffect(() => {
    if (!p) return;
    void (p.request({ method: 'eth_accounts' }) as Promise<string[]>).then((a) => { if (a?.[0]) setAccount(a[0]); }).catch(() => {});
  }, [p]);

  const connect = async () => { if (!p) return; try { setAccount(await connectOnBase(p)); } catch (e) { toast(errText(e)); } };
  const state = pools?.find((s) => s.def.address === open);
  if (state) {
    return <PoolPage s={state} account={account} position={positions.get(state.def.address) ?? null} p={p} connect={connect} toast={toast} onBack={() => setOpen(null)} reload={load} />;
  }
  const mine = pools?.filter((s) => positions.has(s.def.address)) ?? [];
  const total = mine.reduce((t, s) => { const x = positions.get(s.def.address)!; return t + num(x.a, poolToken(s.def.a).decimals) * s.priceA + num(x.b, poolToken(s.def.b).decimals) * s.priceB; }, 0);
  const sortedPools = [...(pools ?? [])].sort((x, y) => y.tvl - x.tvl);
  return (
    <div className="ig-feed" style={{ gap: 14 }}>
      <div className="fx-panel cx-head" data-test="earn-head">
        <div className="fx-kicker">Earn · Provide liquidity on Base</div>
        <h2 style={{ margin: '6px 0 4px' }}>Earn trading fees with your crypto</h2>
        <p className="cx-sub">Put two tokens into a pool on <b>Aerodrome</b>, Base&rsquo;s biggest exchange. Every trade through the pool pays a fee (0.05%–1%), shared among everyone in it by their share. You get LP tokens for your share; they stay in your wallet and you can withdraw any time.</p>
        <details className="ex-risk">
          <summary>Risks: read before depositing</summary>
          <ul>
            <li><b>Impermanent loss.</b> When one token&rsquo;s price moves against the other, the pool sells the riser and buys the faller. You can end up with less than if you had just held, and fees may not make up for it. We show the difference for deposits made here.</li>
            <li><b>Fee estimates change daily.</b> The yearly figure is the last 24 hours of trading fees × 365, divided by the pool&rsquo;s size. It is not a promise.</li>
            <li><b>Smart-contract risk.</b> Aerodrome&rsquo;s contracts are third-party code. A bug or exploit could lose the money in a pool. Collective didn&rsquo;t write them and can&rsquo;t undo anything.</li>
            <li><b>No rewards beyond fees.</b> Aerodrome&rsquo;s AERO rewards for these pools ended on 22 Oct 2026; deposits here earn trading fees only.</li>
          </ul>
        </details>
        {!p ? <p className="cx-sub">Install a wallet such as MetaMask or Coinbase Wallet to take part.</p>
          : account ? <div className="cx-total"><div><span>Your liquidity</span><b data-test="earn-total">{usd(total)}</b></div><div><span>Wallet</span><b className="fx-mono" style={{ fontSize: 15 }}>{short(account)}</b></div></div>
            : <button className="fx-btn" style={{ marginTop: 8 }} onClick={() => void connect()}>Connect wallet</button>}
        <p className="cx-fine">Collective takes no fee on liquidity. Numbers: reserves read from Base, liquidity and volume from GeckoTerminal.</p>
      </div>
      <div className="fx-panel cx-list">
        <div className="ex-row ex-hdr"><span>Pool</span><span>Liquidity · 24h volume</span><span>Est. yearly fees</span></div>
        {err && !pools ? <p className="cx-sub">{err}</p> : null}
        {!pools && !err ? <p className="cx-sub">Loading pools…</p> : null}
        {sortedPools.map((s) => {
          const pos = positions.get(s.def.address);
          return (
            <button key={s.def.address} className="ex-row" data-test="pool-row" onClick={() => setOpen(s.def.address)}>
              <span className="ex-c"><b>{pairName(s.def)}</b><small>{s.def.stable ? 'Stable' : 'Volatile'} · {(s.feeBps / 100).toString()}% fee{pos ? ' · You’re in' : ''}</small></span>
              <span className="ex-c"><b>{usd(s.tvl)}</b><small>{usd(s.volume24)} today</small></span>
              <span className="ex-c ex-r"><b>{pct(s.apr)}</b><small>{s.apr !== null && s.apr > 100 ? 'unusually high' : 'last 24h'}</small></span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PoolPage({ s, account, position, p, connect, toast, onBack, reload }: {
  s: PoolState; account: string | null; position: Position | null; p: Eip1193 | null; connect: () => Promise<void>; toast: (s: string) => void; onBack: () => void; reload: () => Promise<void>;
}) {
  const ta = poolToken(s.def.a), tb = poolToken(s.def.b);
  const symA = shownSymbol(s.def.a), symB = shownSymbol(s.def.b);
  const ethA = s.def.a === 'WETH', ethB = s.def.b === 'WETH';
  const [textA, setTextA] = useState('');
  const [textB, setTextB] = useState('');
  const [bal, setBal] = useState<{ a: bigint; b: bigint } | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [share, setShare] = useState(100);
  const [done, setDone] = useState<{ text: string; hash: string } | null>(null);

  const readBalances = useCallback(async () => {
    if (!account) return;
    const one = async (t: typeof ta, eth: boolean) => BigInt(eth ? await baseRead('eth_getBalance', [account, 'latest']) : await baseRead('eth_call', [{ to: t.address, data: balanceOfCall(account) }, 'latest']));
    try { setBal({ a: await one(ta, ethA), b: await one(tb, ethB) }); } catch { setBal(null); }
  }, [account, ta, tb, ethA, ethB]);
  useEffect(() => { void readBalances(); }, [readBalances]);

  const amtA = parseUnits(textA, ta.decimals), amtB = parseUnits(textB, tb.decimals);
  const editA = (t: string) => { setTextA(t); const v = parseUnits(t, ta.decimals); setTextB(v ? plain(pairAmount(v, s.ra, s.rb), tb.decimals) : ''); };
  const editB = (t: string) => { setTextB(t); const v = parseUnits(t, tb.decimals); setTextA(v ? plain(pairAmount(v, s.rb, s.ra), ta.decimals) : ''); };
  const usable = (v: bigint, eth: boolean) => (eth ? (v > GAS_RESERVE ? v - GAS_RESERVE : 0n) : v);
  const shortOf = bal && amtA && amtB ? (amtA > usable(bal.a, ethA) ? symA : amtB > usable(bal.b, ethB) ? symB : null) : null;
  const newShare = amtA && s.ra > 0n ? (Number(amtA) / (Number(s.ra) + Number(amtA))) * 100 : null;
  const valueIn = amtA && amtB ? num(amtA, ta.decimals) * s.priceA + num(amtB, tb.decimals) * s.priceB : 0;

  const send = async (from: string, c: TxCall, what: string): Promise<string> => {
    setStep(`Confirm ${what} in your wallet…`);
    const hash = (await p!.request({ method: 'eth_sendTransaction', params: [{ from, to: c.to, data: c.data, value: c.value }] })) as string;
    setStep('Waiting for Base…');
    if (!(await waitReceipt(p!, hash))) throw new Error(`${what[0].toUpperCase()}${what.slice(1)} failed on Base; nothing changed except the network fee.`);
    return hash;
  };
  const approveIfNeeded = async (from: string, token: string, amount: bigint, label: string) => {
    const have = BigInt(await baseRead('eth_call', [{ to: token, data: allowanceData(from, AERO_ROUTER) }, 'latest']));
    if (have < amount) await send(from, { to: token, data: approveData(AERO_ROUTER, amount), value: '0x0' }, `allowing Aerodrome to take exactly ${label}`);
  };
  const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 20 * 60);

  const deposit = async () => {
    if (!p || !amtA || !amtB) return;
    try {
      const from = account ?? (await connectOnBase(p));
      if (!ethA) await approveIfNeeded(from, ta.address, amtA, `${textA} ${symA}`);
      if (!ethB) await approveIfNeeded(from, tb.address, amtB, `${textB} ${symB}`);
      const call = addLiquidityCall(s.def, { a: amtA, b: amtB, minA: atLeast(amtA, SLIPPAGE_BPS), minB: atLeast(amtB, SLIPPAGE_BPS) }, from, deadline());
      const hash = await send(from, call, 'the deposit');
      recordDeposit(localStorage, from, s.def.address, { add: { a: num(amtA, ta.decimals), b: num(amtB, tb.decimals) } });
      setDone({ text: `Deposited ${textA} ${symA} + ${textB} ${symB}. You’re now earning ${pairName(s.def)} fees.`, hash });
      setTextA(''); setTextB('');
      await reload(); await readBalances();
    } catch (e) { toast((e as { code?: number }).code === 4001 ? 'Cancelled in your wallet' : errText(e)); } finally { setStep(null); }
  };

  const outLp = position ? (position.lp * BigInt(share)) / 100n : 0n;
  const out = underlying(outLp, s.supply, s.ra, s.rb);
  const withdraw = async () => {
    if (!p || !position || outLp <= 0n) return;
    try {
      const from = account ?? (await connectOnBase(p));
      await approveIfNeeded(from, s.def.address, outLp, `${share}% of your LP tokens`);
      const call = removeLiquidityCall(s.def, outLp, atLeast(out.a, SLIPPAGE_BPS), atLeast(out.b, SLIPPAGE_BPS), from, deadline());
      const hash = await send(from, call, 'the withdrawal');
      recordDeposit(localStorage, from, s.def.address, { withdrawFraction: share / 100 });
      setDone({ text: `Withdrew about ${formatUnits(out.a, ta.decimals)} ${symA} + ${formatUnits(out.b, tb.decimals)} ${symB}.`, hash });
      await reload(); await readBalances();
    } catch (e) { toast((e as { code?: number }).code === 4001 ? 'Cancelled in your wallet' : errText(e)); } finally { setStep(null); }
  };
  const collect = async () => {
    if (!p || !position) return;
    try {
      const from = account ?? (await connectOnBase(p));
      const hash = await send(from, claimFeesCall(s.def), 'collecting your fees');
      setDone({ text: `Collected ${formatUnits(position.feeA, ta.decimals)} ${s.def.a} + ${formatUnits(position.feeB, tb.decimals)} ${s.def.b} in fees.`, hash });
      await reload(); await readBalances();
    } catch (e) { toast((e as { code?: number }).code === 4001 ? 'Cancelled in your wallet' : errText(e)); } finally { setStep(null); }
  };

  const dep = account ? loadDeposits(localStorage, account)[s.def.address] : undefined;
  const posValue = position ? num(position.a, ta.decimals) * s.priceA + num(position.b, tb.decimals) * s.priceB : 0;
  const feeValue = position ? num(position.feeA, ta.decimals) * s.priceA + num(position.feeB, tb.decimals) * s.priceB : 0;
  const diff = position && dep && s.priceA && s.priceB ? vsHolding({ a: num(position.a, ta.decimals), b: num(position.b, tb.decimals) }, dep, { a: s.priceA, b: s.priceB }) : null;

  return (
    <div className="ig-feed" style={{ gap: 14 }}>
      <div className="fx-panel cx-token" data-test="pool-page">
        <button className="fx-btn small ghost" onClick={onBack}>← All pools</button>
        <div className="cx-title"><b>{pairName(s.def)}</b><span>{s.def.stable ? 'Stable' : 'Volatile'} pool · {s.feeBps / 100}% fee per trade · Aerodrome</span></div>
        <div className="cx-stats">
          <div><span>Liquidity</span><b>{usd(s.tvl)}</b></div>
          <div><span>Volume, 24h</span><b>{usd(s.volume24)}</b></div>
          <div><span>Fees paid to LPs, 24h</span><b>{usd((s.volume24 * s.feeBps) / 10_000)}</b></div>
          <div><span>Est. yearly fees</span><b>{pct(s.apr)}</b></div>
          <div><span>In the pool</span><b>{formatUnits(s.ra, ta.decimals, 2)} {symA}</b></div>
          <div><span>&nbsp;</span><b>{formatUnits(s.rb, tb.decimals, 2)} {symB}</b></div>
        </div>
        <p className="cx-fine">Pool contract <a href={`${BASE_EXPLORER}/address/${s.def.address}`} target="_blank" rel="noreferrer" className="fx-mono">{short(s.def.address)}</a> · router <a href={`${BASE_EXPLORER}/address/${AERO_ROUTER}`} target="_blank" rel="noreferrer" className="fx-mono">{short(AERO_ROUTER)}</a></p>
      </div>

      {position ? (
        <div className="fx-panel cx-head" data-test="lp-position">
          <div className="fx-kicker">Your position</div>
          <div className="cx-stats">
            <div><span>Value now</span><b>{usd(posValue)}</b></div>
            <div><span>Share of pool</span><b>{s.supply > 0n ? `${((Number(position.lp) / Number(s.supply)) * 100).toPrecision(2)}%` : '–'}</b></div>
            <div><span>{symA}</span><b>{formatUnits(position.a, ta.decimals)}</b></div>
            <div><span>{symB}</span><b>{formatUnits(position.b, tb.decimals)}</b></div>
            <div><span>Fees ready to collect</span><b data-test="lp-fees">{usd(feeValue)}</b></div>
            <div><span>Compared with holding</span><b style={{ color: diff === null ? undefined : diff < 0 ? 'var(--pr-no)' : 'var(--pr-yes)' }}>{diff === null ? 'deposit here to track' : Math.abs(diff) < 0.005 ? '$0' : `${diff < 0 ? '−' : '+'}${usd(Math.abs(diff))}`}</b></div>
          </div>
          {position.feeA > 0n || position.feeB > 0n ? (
            <button className="fx-btn small ghost" style={{ marginTop: 10 }} disabled={!!step} onClick={() => void collect()}>
              Collect fees: {formatUnits(position.feeA, ta.decimals)} {s.def.a} + {formatUnits(position.feeB, tb.decimals)} {s.def.b}
            </button>
          ) : null}
          <p className="cx-fine">Fees are paid in the tokens traded ({s.def.a === 'WETH' || s.def.b === 'WETH' ? 'WETH is wrapped ETH; swap it to ETH any time' : 'collected straight to your wallet'}). &ldquo;Compared with holding&rdquo; uses deposits made on this device, at today&rsquo;s prices, before fees.</p>
          <div className="sw-box">
            <div className="sw-lbl"><span>Withdraw</span><span>{share}% of your position</span></div>
            <div className="row" style={{ gap: 6, marginTop: 8 }}>{[25, 50, 75, 100].map((v) => <button key={v} className={`fx-chip ${share === v ? 'on' : ''}`} onClick={() => setShare(v)}>{v}%</button>)}</div>
            <div className="sw-details"><div><span>You get about</span><b data-test="lp-out">{formatUnits(out.a, ta.decimals)} {symA} + {formatUnits(out.b, tb.decimals)} {symB}</b></div></div>
          </div>
          <button className="fx-btn ghost sw-go" data-test="lp-withdraw" disabled={!!step} onClick={() => void withdraw()}>{step ?? `Withdraw ${share}%`}</button>
        </div>
      ) : null}

      <div className="fx-panel sw-card" data-test="lp-deposit">
        <div className="fx-kicker">Deposit</div>
        <p className="cx-sub" style={{ margin: 0 }}>Pools take both tokens at today&rsquo;s ratio: type one amount and the other fills in.</p>
        <div className="sw-box">
          <div className="sw-lbl"><span>{symA}</span>{bal ? <button className="sw-max" onClick={() => editA(plain(usable(bal.a, ethA), ta.decimals))}>Balance {formatUnits(bal.a, ta.decimals)}</button> : null}</div>
          <div className="sw-row"><input inputMode="decimal" placeholder="0" value={textA} aria-label={`Deposit ${symA}`} onChange={(e) => editA(e.target.value.replace(',', '.'))} /><b>{symA}</b></div>
        </div>
        <div className="sw-box">
          <div className="sw-lbl"><span>{symB}</span>{bal ? <button className="sw-max" onClick={() => editB(plain(usable(bal.b, ethB), tb.decimals))}>Balance {formatUnits(bal.b, tb.decimals)}</button> : null}</div>
          <div className="sw-row"><input inputMode="decimal" placeholder="0" value={textB} aria-label={`Deposit ${symB}`} onChange={(e) => editB(e.target.value.replace(',', '.'))} /><b>{symB}</b></div>
        </div>
        {amtA && amtB ? (
          <div className="sw-details" data-test="lp-details">
            <div><span>Value</span><b>{usd(valueIn)}</b></div>
            <div><span>Your share of the pool</span><b>{newShare === null ? '–' : `${newShare < 0.01 ? '<0.01' : newShare.toPrecision(2)}%`}</b></div>
            <div><span>Est. fees at today&rsquo;s volume</span><b>{s.apr === null ? '–' : `${usd((valueIn * s.apr) / 100 / 365)} a day`}</b></div>
            <div><span>Price can move before it lands</span><b>up to 0.5%</b></div>
            <div><span>Collective fee</span><b>None</b></div>
          </div>
        ) : null}
        <button className="fx-btn sw-go" data-test="lp-go" disabled={!p || !!step || (!!account && (!amtA || !amtB || !!shortOf))} onClick={() => void (account ? deposit() : connect())}>
          {!p ? 'Install a wallet to deposit' : step ?? (!account ? 'Connect wallet' : shortOf ? `Not enough ${shortOf}` : !amtA || !amtB ? 'Enter an amount' : `Deposit ${textA} ${symA} + ${textB} ${symB}`)}
        </button>
        {done ? <p className="sw-done ok" data-test="lp-done">{done.text} <a href={`${BASE_EXPLORER}/tx/${done.hash}`} target="_blank" rel="noreferrer">View on Basescan</a></p> : null}
      </div>
    </div>
  );
}
