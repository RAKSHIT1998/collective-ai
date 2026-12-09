// The person's own Ethereum wallet (MetaMask, Coinbase Wallet, Rabby…), used
// on Base. Collective never sees keys: the wallet signs and sends.
import { BASE_CHAIN_HEX, BASE_EXPLORER, BASE_RPC } from '@core/swap';

export type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
export const wallet = (): Eip1193 | null => (typeof window === 'undefined' ? null : ((window as unknown as { ethereum?: Eip1193 }).ethereum ?? null));
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Asks for the account and moves the wallet to Base (adding Base if it doesn't know it). */
export async function connectOnBase(p: Eip1193): Promise<string> {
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

/** Waits for a transaction to be mined; true when it succeeded. */
export async function waitReceipt(p: Eip1193, hash: string): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    const r = (await p.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status?: string } | null;
    if (r?.status) return r.status === '0x1';
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error('Still waiting for Base after 4 minutes. Check the transaction on Basescan.');
}

/** A JSON-RPC read from Base's public node. */
export async function baseRead(method: string, params: unknown[]): Promise<string> {
  const res = await fetch(BASE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await res.json()) as { result?: string; error?: { message?: string } };
  if (j.result === undefined) throw new Error(j.error?.message ?? 'Base is busy; trying again shortly.');
  return j.result;
}
