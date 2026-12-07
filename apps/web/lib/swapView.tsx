'use client';
// Swap: trade tokens on Base from your own wallet (MetaMask, Coinbase Wallet,
// Rabby…). Collective never holds funds or keys; the wallet signs a single
// transaction to KyberSwap's router, which pays the result straight back to
// it. The fee and every party involved are shown before the wallet asks.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Built, Quote, Token } from '@core/swap';
import {
  BASE_CHAIN_HEX, BASE_EXPLORER, BASE_RPC, KYBER_ROUTER, TOKENS, allowanceData, approveData, balanceOfData, buildSwap, checkBuilt,
  decodeUint, feeConfig, feeOf, formatUnits, getQuote, isNative, minOut, parseUnits, spendable, valueLoss, venues,
} from '@core/swap';
import { saveFill } from '@core/markets';
import { errText, useInterval } from './communityUi';

interface Eip1193 {
  request(a: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(ev: string, fn: (...a: unknown[]) => void): void;
  removeListener?(ev: string, fn: (...a: unknown[]) => void): void;
}
const provider = (): Eip1193 | null => (typeof window === 'undefined' ? null : ((window as unknown as { ethereum?: Eip1193 }).ethereum ?? null));

/** Collective's fee receiver, set when the site is built. No address: no fee. */
const FEE = feeConfig(process.env.NEXT_PUBLIC_SWAP_FEE_RECEIVER);
const SLIPPAGES = [10, 50, 100];
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usd = (s: string | number | undefined) => (s === undefined || Number.isNaN(Number(s)) ? '' : `$${Number(s).toLocaleString('en', { maximumFractionDigits: Number(s) < 1 ? 4 : 2 })}`);

async function waitReceipt(p: Eip1193, hash: string): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    const r = (await p.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status?: string } | null;
    if (r?.status) return r.status === '0x1';
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error('Still waiting for Base after 4 minutes. Check the transaction on Basescan.');
}

/** What a finished swap reports (token units, dollar values from the quote). */
export interface SwapFill { account: string; hash: string; from: string; to: string; amountIn: number; amountOut: number; usdIn: number; usdOut: number }

export function SwapView({ toast, initialFrom, initialTo, onSwapped, embedded }: {
  toast: (s: string) => void; initialFrom?: string; initialTo?: string; onSwapped?: (f: SwapFill) => void; embedded?: boolean;
}) {
  const [account, setAccount] = useState<string | null>(null);
  const [chain, setChain] = useState<string | null>(null);
  const [from, setFrom] = useState<Token>(() => TOKENS.find((t) => t.symbol === initialFrom) ?? TOKENS[0]);
  const [to, setTo] = useState<Token>(() => TOKENS.find((t) => t.symbol === initialTo) ?? TOKENS[1]);
  const [text, setText] = useState('');
  const [slip, setSlip] = useState(50);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [qErr, setQErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [balances, setBalances] = useState<Record<string, bigint>>({});
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<{ hash: string; ok: boolean } | null>(null);
  const seq = useRef(0);

  const amountIn = parseUnits(text, from.decimals);
  const onBase = chain === BASE_CHAIN_HEX;
  const p = provider();

  // ---- wallet
  useEffect(() => {
    if (!p) return;
    const acc = (a: unknown) => setAccount((a as string[])[0] ?? null);
    const ch = (c: unknown) => setChain(String(c));
    void p.request({ method: 'eth_accounts' }).then(acc).catch(() => {});
    void p.request({ method: 'eth_chainId' }).then(ch).catch(() => {});
    p.on?.('accountsChanged', acc); p.on?.('chainChanged', ch);
    return () => { p.removeListener?.('accountsChanged', acc); p.removeListener?.('chainChanged', ch); };
  }, [p]);

  const connect = async () => {
    if (!p) return;
    try {
      const a = (await p.request({ method: 'eth_requestAccounts' })) as string[];
      setAccount(a[0] ?? null);
      setChain(String(await p.request({ method: 'eth_chainId' })));
    } catch (e) { toast(errText(e)); }
  };
  const switchToBase = async () => {
    if (!p) return;
    try {
      await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BASE_CHAIN_HEX }] });
    } catch (e) {
      if ((e as { code?: number }).code !== 4902) { toast(errText(e)); return; }
      await p.request({ method: 'wallet_addEthereumChain', params: [{ chainId: BASE_CHAIN_HEX, chainName: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [BASE_RPC], blockExplorerUrls: [BASE_EXPLORER] }] }).catch((e2) => toast(errText(e2)));
    }
    setChain(String(await p.request({ method: 'eth_chainId' })));
  };

  const loadBalances = useCallback(async () => {
    if (!p || !account || !onBase) return;
    const out: Record<string, bigint> = {};
    for (const t of [from, to]) {
      try {
        out[t.symbol] = isNative(t)
          ? BigInt((await p.request({ method: 'eth_getBalance', params: [account, 'latest'] })) as string)
          : decodeUint((await p.request({ method: 'eth_call', params: [{ to: t.address, data: balanceOfData(account) }, 'latest'] })) as string);
      } catch { /* leave unknown */ }
    }
    setBalances((b) => ({ ...b, ...out }));
  }, [p, account, onBase, from, to]);
  useEffect(() => { void loadBalances(); }, [loadBalances]);

  // ---- quotes (refreshed every 20 s; only the newest request counts)
  const refresh = useCallback(async () => {
    const n = ++seq.current;
    if (!amountIn || amountIn === 0n || from.symbol === to.symbol) { setQuote(null); setQErr(null); return; }
    setLoading(true);
    try {
      const q = await getQuote(from, to, amountIn, FEE);
      if (n === seq.current) { setQuote(q); setQErr(null); }
    } catch (e) { if (n === seq.current) { setQuote(null); setQErr(errText(e)); } }
    if (n === seq.current) setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to, amountIn?.toString()]);
  useEffect(() => { const t = setTimeout(() => { void refresh(); }, 400); return () => clearTimeout(t); }, [refresh]);
  useInterval(() => { if (!step) void refresh(); }, 20000);

  const out = quote ? BigInt(quote.summary.amountOut) : null;
  const least = out !== null ? minOut(out, slip) : null;
  const fee = FEE && amountIn ? feeOf(amountIn, FEE.bps) : 0n;
  const loss = quote ? valueLoss(quote.summary) : null;
  const bal = balances[from.symbol];
  const short_ = bal !== undefined && amountIn !== null && amountIn > bal;

  const swap = async () => {
    if (!p || !account || !quote || !amountIn || least === null) return;
    setDone(null);
    try {
      // Approve the router for exactly this amount (tokens only; ETH needs none).
      if (!isNative(from)) {
        setStep('Checking approval…');
        const allowed = decodeUint((await p.request({ method: 'eth_call', params: [{ to: from.address, data: allowanceData(account, KYBER_ROUTER) }, 'latest'] })) as string);
        if (allowed < amountIn) {
          if (allowed > 0n && from.symbol === 'USDT') {
            setStep('Approve in your wallet (reset USDT allowance)…');
            await waitReceipt(p, (await p.request({ method: 'eth_sendTransaction', params: [{ from: account, to: from.address, data: approveData(KYBER_ROUTER, 0n) }] })) as string);
          }
          setStep(`Approve ${formatUnits(amountIn, from.decimals)} ${from.symbol} in your wallet…`);
          const h = (await p.request({ method: 'eth_sendTransaction', params: [{ from: account, to: from.address, data: approveData(KYBER_ROUTER, amountIn) }] })) as string;
          setStep('Waiting for the approval on Base…');
          if (!(await waitReceipt(p, h))) throw new Error('The approval failed on Base.');
        }
      }
      setStep('Preparing the swap…');
      const b: Built = await buildSwap(quote, account, slip);
      const bad = checkBuilt(b, quote, from, least);
      if (bad) { void refresh(); throw new Error(bad); }
      setStep('Confirm the swap in your wallet…');
      const hash = (await p.request({ method: 'eth_sendTransaction', params: [{ from: account, to: b.routerAddress, data: b.data, value: '0x' + BigInt(b.transactionValue || '0').toString(16) }] })) as string;
      setStep('Waiting for Base…');
      const ok = await waitReceipt(p, hash);
      setDone({ hash, ok });
      if (ok) {
        const fill = {
          account, hash, from: from.symbol, to: to.symbol,
          amountIn: Number(amountIn) / 10 ** from.decimals, amountOut: Number(BigInt(b.amountOut)) / 10 ** to.decimals,
          usdIn: Number(quote.summary.amountInUsd) || 0, usdOut: Number(quote.summary.amountOutUsd) || 0,
        };
        // Kept on this device only, for the profit/loss in Crypto → Portfolio.
        try { saveFill(localStorage, account, { ...fill, at: Date.now() }); } catch { /* storage full or off */ }
        onSwapped?.(fill);
      }
      toast(ok ? 'Swap done' : 'The swap failed on Base; nothing was swapped');
      if (ok) setText('');
      void loadBalances();
    } catch (e) {
      const code = (e as { code?: number }).code;
      toast(code === 4001 ? 'Cancelled in your wallet' : errText(e));
    } finally { setStep(null); }
  };

  const action = (() => {
    if (!p) return { label: 'Install a wallet to swap', on: undefined };
    if (!account) return { label: 'Connect wallet', on: connect };
    if (!onBase) return { label: 'Switch to Base', on: switchToBase };
    if (step) return { label: step, on: undefined };
    if (!amountIn) return { label: 'Enter an amount', on: undefined };
    if (short_) return { label: `Not enough ${from.symbol}`, on: undefined };
    if (!quote || loading) return { label: loading ? 'Getting the best price…' : 'No quote', on: undefined };
    return { label: isNative(from) ? `Swap ${from.symbol} for ${to.symbol}` : `Approve & swap ${from.symbol}`, on: swap };
  })();

  const pick = (which: 'from' | 'to', sym: string) => {
    const t = TOKENS.find((x) => x.symbol === sym)!;
    if (which === 'from') { if (t.symbol === to.symbol) setTo(from); setFrom(t); setText(''); } else { if (t.symbol === from.symbol) setFrom(to); setTo(t); }
    setQuote(null);
  };

  return (
    <div className="sw">
      <div className={embedded ? 'sw-card' : 'fx-panel sw-card'} data-test="swap">
        {embedded ? (account ? <span className="sw-acct" title={account}>{short(account)}{onBase ? ' · Base' : ' · other network'}</span> : null) : (
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
            <div>
              <div className="fx-kicker">Swap · Base · real money</div>
              <h2 style={{ margin: '4px 0 0' }}>Swap tokens from your own wallet</h2>
            </div>
            {account ? <span className="sw-acct" title={account}>{short(account)}{onBase ? ' · Base' : ' · other network'}</span> : null}
          </div>
        )}

        <div className="sw-box">
          <div className="sw-lbl"><span>You pay</span>{bal !== undefined ? <button className="ig-link inline" onClick={() => setText(formatUnits(spendable(from, bal), from.decimals, from.decimals))}>Balance {formatUnits(bal, from.decimals)} · Max</button> : null}</div>
          <div className="sw-row">
            <input inputMode="decimal" placeholder="0" value={text} aria-label="Amount to pay" onChange={(e) => setText(e.target.value.replace(',', '.'))} />
            <select aria-label="Token to pay" value={from.symbol} onChange={(e) => pick('from', e.target.value)}>{TOKENS.map((t) => <option key={t.symbol}>{t.symbol}</option>)}</select>
          </div>
          <div className="sw-usd">{quote ? usd(quote.summary.amountInUsd) : ''}</div>
        </div>
        <button className="sw-flip" aria-label="Swap direction" onClick={() => { setFrom(to); setTo(from); setText(''); setQuote(null); }}>↓↑</button>
        <div className="sw-box">
          <div className="sw-lbl"><span>You get, about</span>{balances[to.symbol] !== undefined ? <span>Balance {formatUnits(balances[to.symbol], to.decimals)}</span> : null}</div>
          <div className="sw-row">
            <output data-test="out">{out !== null ? formatUnits(out, to.decimals) : loading ? '…' : '0'}</output>
            <select aria-label="Token to get" value={to.symbol} onChange={(e) => pick('to', e.target.value)}>{TOKENS.map((t) => <option key={t.symbol}>{t.symbol}</option>)}</select>
          </div>
          <div className="sw-usd">{quote ? usd(quote.summary.amountOutUsd) : ''}</div>
        </div>

        {qErr ? <div className="sw-warn">{qErr}</div> : null}
        {quote && amountIn && out !== null && least !== null ? (
          <div className="sw-details" data-test="details">
            <div><span>Rate</span><b>1 {from.symbol} ≈ {(Number(out) / 10 ** to.decimals / (Number(amountIn) / 10 ** from.decimals)).toLocaleString('en', { maximumSignificantDigits: 6 })} {to.symbol}</b></div>
            <div><span>You get at least</span><b>{formatUnits(least, to.decimals)} {to.symbol}</b></div>
            <div><span>Collective fee</span><b data-test="fee">{FEE ? `${formatUnits(fee, from.decimals, from.decimals)} ${from.symbol} (0.1%)` : 'None'}</b></div>
            <div><span>Network fee, about</span><b>{usd(quote.summary.gasUsd)}</b></div>
            <div><span>Route</span><b>KyberSwap → {venues(quote.summary).slice(0, 4).join(', ')}</b></div>
            <div><span>Price limit</span><span className="sw-slip">{SLIPPAGES.map((s) => <button key={s} className={`fx-chip ${slip === s ? 'on' : ''}`} onClick={() => setSlip(s)}>{s / 100}%</button>)}</span></div>
          </div>
        ) : null}
        {loss !== null && loss > 0.03 ? <div className="sw-warn">This trade loses about {Math.round(loss * 100)}% of its value to price impact and fees. Try a smaller amount.</div> : null}

        <button className="fx-btn sw-go" disabled={!action.on} onClick={() => void action.on?.()}>{action.label}</button>
        {done ? <div className={`sw-done ${done.ok ? 'ok' : 'bad'}`}>{done.ok ? 'Swapped.' : 'Failed on Base; nothing was swapped (the network fee was still paid).'} <a href={`${BASE_EXPLORER}/tx/${done.hash}`} target="_blank" rel="noreferrer">View on Basescan</a></div> : null}
      </div>

      {embedded ? <p className="sw-fine">From your own wallet via KyberSwap on Base. Collective fee {FEE ? '0.1%' : 'none'}, shown above before you confirm. Swaps are final and prices move fast; you can lose money. Not advice.</p> : <div className="fx-panel sw-about">
        <div className="fx-kicker">How this works</div>
        <ul>
          <li><b>Your wallet, your keys.</b> Collective never holds your tokens. Your wallet signs one transaction to <a href={`${BASE_EXPLORER}/address/${KYBER_ROUTER}`} target="_blank" rel="noreferrer">KyberSwap&rsquo;s router</a> on Base, which finds the best price across Base&rsquo;s exchanges and sends the result straight back to your wallet.</li>
          <li><b>Fees.</b> {FEE ? <>Collective takes 0.1% of what you swap, in the same transaction, sent to <a href={`${BASE_EXPLORER}/address/${FEE.receiver}`} target="_blank" rel="noreferrer">{short(FEE.receiver)}</a>. </> : <>Collective takes no fee right now. </>}You also pay Base&rsquo;s network fee, and the exchanges&rsquo; own fees are already in the price. If the price comes in better than quoted, KyberSwap may keep part of the difference.</li>
          <li><b>Approvals.</b> For tokens other than ETH, your wallet first approves the router for exactly the amount you swap, not more.</li>
          <li><b>Risk.</b> Swaps are final and crypto prices move fast; you can lose money. This isn&rsquo;t advice. Check your country&rsquo;s rules and taxes before trading.</li>
          <li><b>Separate from Predict.</b> Predict uses points only; nothing here touches points, and points can&rsquo;t be swapped.</li>
        </ul>
      </div>}
    </div>
  );
}
