'use client';
// The browser's wallet storage: only the passphrase-encrypted wallet file
// is kept (localStorage). The unlocked key lives in memory while the page
// is open and is forgotten on reload or when the person locks it.
import type { SolanaCluster } from '@core/wallet';

const WALLET_KEY = 'collective.web.wallet.v1';
const CLUSTER_KEY = 'collective.web.wallet.cluster.v1';

export function loadLockedWallet(): string | null {
  try {
    return localStorage.getItem(WALLET_KEY);
  } catch {
    return null;
  }
}

export function saveLockedWallet(locked: string) {
  localStorage.setItem(WALLET_KEY, locked);
}

export function forgetWallet() {
  localStorage.removeItem(WALLET_KEY);
}

export function loadCluster(): SolanaCluster {
  try {
    const c = localStorage.getItem(CLUSTER_KEY);
    return c === 'testnet' ? 'testnet' : 'devnet';
  } catch {
    return 'devnet';
  }
}

export function saveCluster(c: SolanaCluster) {
  localStorage.setItem(CLUSTER_KEY, c);
}
