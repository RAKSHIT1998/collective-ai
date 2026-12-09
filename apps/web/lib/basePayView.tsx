'use client';
// Paying and tipping on Base in USDC or ETH, from the payer's own wallet to
// the address the seller or creator published. Nothing passes through
// Collective; its 0.1% fee (when the site has a fee address) is a separate
// transfer on top, shown before the wallet asks.
import { useEffect, useState } from 'react';
import type { Charge, PayAsset } from '@core/basePay';
import { PAY_ASSETS, baseAddress, payToken, paymentCalls } from '@core/basePay';
import type { SocialClient } from '@core/socialClient';
import { BASE_CHAIN_HEX, BASE_EXPLORER, BASE_RPC, balanceOfData, decodeUint, feeConfig, formatUnits, isNative, parseUnits } from '@core/swap';
import { Modal, errText } from './communityUi';

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
const wallet = (): Eip1193 | null => (typeof window === 'undefined' ? null : ((window as unknown as { ethereum?: Eip1193 }).ethereum ?? null));
const FEE_RECEIVER = process.env.NEXT_PUBLIC_SWAP_FEE_RECEIVER;
const FEE = feeConfig(FEE_RECEIVER);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

async function connectOnBase(p: Eip1193): Promise<string> {
  const a = ((await p.request({ method: 'eth_requestAccounts' })) as string[])[0];
  if (!a) throw new Error('No account in your wallet.');
  if (String(await p.request({ method: 'eth_chainId' })) !== BASE_CHAIN_HEX) {
    try { await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BASE_CHAIN_HEX }] }); } catch (e) {
      if ((e as { code?: number }).code !== 4902) throw e;
      await p.request({ method: 'wallet_addEthereumChain', params: [{ chainId: BASE_CHAIN_HEX, chainName: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [BASE_RPC], blockExplorerUrls: [BASE_EXPLORER] }] });
    }
  }
  return a;
}
async function waitReceipt(p: Eip1193, hash: string): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    const r = (await p.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status?: string } | null;
    if (r?.status) return r.status === '0x1';
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error('Still waiting for Base after 4 minutes. Check the transaction on Basescan.');
}

export interface Paid { hash: string; asset: PayAsset; amount: string; feePaid: boolean }

/**
 * Pays `payee` on Base. With a charge (a listing), the asset and usually the
 * amount are fixed; without one (a tip), the payer chooses both.
 */
export function BasePayModal({ payee, payeeName, charge, title, onClose, onPaid, toast }: {
  payee: string; payeeName: string; charge?: Charge; title: string; onClose: () => void; onPaid?: (p: Paid) => void; toast: (s: string) => void;
}) {
  const [asset, setAsset] = useState<PayAsset>(charge?.asset ?? 'USDC');
  const t = payToken(asset);
  const [text, setText] = useState(() => (charge?.amount != null ? formatUnits(charge.amount, t.decimals, t.decimals).replace(/,/g, '') : ''));
  const [account, setAccount] = useState<string | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<Paid | null>(null);
  const fixed = charge?.amount != null;
  const amount = parseUnits(text, t.decimals);
  const p = wallet();
  const to = baseAddress(payee);
  let plan: ReturnType<typeof paymentCalls> | null = null;
  try { plan = to && amount ? paymentCalls(asset, to, amount, FEE_RECEIVER) : null; } catch { plan = null; }
  const total = plan && amount ? amount + plan.fee : null;
  const short_ = balance !== null && total !== null && total > balance;

  useEffect(() => {
    if (!account) return;
    const read = isNative(t)
      ? p?.request({ method: 'eth_getBalance', params: [account, 'latest'] }).then((v) => BigInt(v as string))
      : p?.request({ method: 'eth_call', params: [{ to: t.address, data: balanceOfData(account) }, 'latest'] }).then((v) => decodeUint(v as string));
    void read?.then(setBalance).catch(() => setBalance(null));
  }, [account, t, p]);

  const pay = async () => {
    if (!p || !plan || !amount) return;
    try {
      const from = account ?? await connectOnBase(p);
      setAccount(from);
      setStep(`Confirm the payment to ${payeeName} in your wallet…`);
      const [payment, fee] = plan.calls;
      const hash = (await p.request({ method: 'eth_sendTransaction', params: [{ from, ...payment }] })) as string;
      setStep('Waiting for Base…');
      if (!(await waitReceipt(p, hash))) throw new Error('The payment failed on Base; nothing was sent (the network fee was still paid).');
      let feePaid = !fee;
      if (fee) {
        // The payment has gone through; the fee is a separate transfer the payer can still decline.
        try {
          setStep('Paid. Now confirm Collective’s 0.1% fee in your wallet…');
          const fh = (await p.request({ method: 'eth_sendTransaction', params: [{ from, ...fee }] })) as string;
          setStep('Waiting for Base…');
          feePaid = await waitReceipt(p, fh);
        } catch { feePaid = false; }
      }
      const paid = { hash, asset, amount: formatUnits(amount, t.decimals, t.decimals), feePaid };
      setDone(paid);
      onPaid?.(paid);
    } catch (e) {
      toast((e as { code?: number }).code === 4001 ? 'Cancelled in your wallet' : errText(e));
    } finally { setStep(null); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      {done ? (
        <div data-test="paid">
          <p style={{ fontSize: 18, fontWeight: 700, margin: '4px 0' }}>Paid {done.amount} {done.asset} to {payeeName}.</p>
          <p className="cx-sub">{done.feePaid ? (FEE ? 'Collective’s fee was paid too. ' : '') : 'You skipped Collective’s fee; the payment itself went through. '}
            <a href={`${BASE_EXPLORER}/tx/${done.hash}`} target="_blank" rel="noreferrer">View the payment on Basescan</a></p>
          <button className="fx-btn" onClick={onClose}>Done</button>
        </div>
      ) : (
        <>
          <p className="cx-sub" style={{ marginTop: 0 }}>Straight from your wallet to <b>{payeeName}</b>&rsquo;s Base address <a href={`${BASE_EXPLORER}/address/${payee}`} target="_blank" rel="noreferrer" className="fx-mono">{short(payee)}</a>. Collective never holds the money. Payments on Base are final and can&rsquo;t be reversed.</p>
          {charge ? <p className="cx-sub">{charge.note}</p> : null}
          <div className="sw-box">
            <div className="sw-lbl"><span>{fixed ? 'Amount' : 'Amount to send'}</span>{balance !== null ? <span>Balance {formatUnits(balance, t.decimals)}</span> : null}</div>
            <div className="sw-row">
              <input inputMode="decimal" placeholder="0" value={text} readOnly={fixed} aria-label="Amount to pay" onChange={(e) => setText(e.target.value.replace(',', '.'))} />
              <select aria-label="Pay in" value={asset} disabled={!!charge} onChange={(e) => { setAsset(e.target.value as PayAsset); setText(''); }}>{PAY_ASSETS.map((a) => <option key={a}>{a}</option>)}</select>
            </div>
          </div>
          {!fixed && !charge ? <div className="row" style={{ gap: 6, marginTop: 8 }}>{(asset === 'USDC' ? ['1', '5', '10', '25'] : ['0.001', '0.005', '0.01']).map((v) => <button key={v} className="fx-chip" onClick={() => setText(v)}>{v} {asset}</button>)}</div> : null}
          {plan && amount ? (
            <div className="sw-details" data-test="pay-details">
              <div><span>{payeeName} gets</span><b>{formatUnits(amount, t.decimals, t.decimals)} {asset}</b></div>
              <div><span>Collective fee, sent separately</span><b data-test="pay-fee">{plan.fee > 0n ? `${formatUnits(plan.fee, t.decimals, t.decimals)} ${asset} (0.1%)` : 'None'}</b></div>
              <div><span>You pay</span><b>{formatUnits(total!, t.decimals, t.decimals)} {asset} + Base network fee</b></div>
            </div>
          ) : null}
          <button className="fx-btn sw-go" data-test="pay-go" disabled={!p || !plan || !!step || short_} onClick={() => void pay()}>
            {!p ? 'Install a wallet to pay' : step ?? (short_ ? `Not enough ${asset}` : !plan ? 'Enter an amount' : account ? `Pay ${text} ${asset}` : `Connect wallet & pay ${text} ${asset}`)}
          </button>
        </>
      )}
    </Modal>
  );
}

/** Where a person publishes the Base address they get paid and tipped at. */
export function BaseReceiveCard({ social, toast }: { social: SocialClient; toast: (s: string) => void }) {
  const published = baseAddress(social.author(social.me).profile?.wallet_base);
  const [text, setText] = useState(published ?? '');
  const [busy, setBusy] = useState(false);
  const p = wallet();
  const valid = baseAddress(text.trim());
  const save = async (addr: string | null) => {
    setBusy(true);
    try { await social.setBaseWallet(addr); toast(addr ? 'Base address published: people can now pay and tip you' : 'Base address removed'); if (!addr) setText(''); } catch (e) { toast(errText(e)); }
    setBusy(false);
  };
  return (
    <div className="fx-panel cx-head" data-test="base-receive">
      <div className="fx-kicker">Get paid on Base · USDC or ETH</div>
      <p className="cx-sub">Publish a Base address (0x…) to let buyers pay you for listings and people tip you, straight to your wallet. It&rsquo;s public on your profile; only you hold the key. {published ? <>Now: <span className="fx-mono">{short(published)}</span>.</> : 'None published yet.'}</p>
      <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="0x…" aria-label="Base address" className="fx-mono" />
        {p ? <button className="fx-btn small ghost" disabled={busy} onClick={async () => { try { setText(await connectOnBase(p)); } catch (e) { toast(errText(e)); } }}>Use my wallet</button> : null}
      </div>
      {text.trim() && !valid ? <p className="cx-sub" style={{ color: 'var(--pr-no)' }}>That isn&rsquo;t a Base address: it starts with 0x and has 40 more characters. Solana addresses don&rsquo;t work here.</p> : null}
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        <button className="fx-btn small" disabled={busy || !valid || valid === published} onClick={() => void save(valid)}>Publish</button>
        {published ? <button className="fx-btn small ghost" disabled={busy} onClick={() => void save(null)}>Remove</button> : null}
      </div>
    </div>
  );
}
