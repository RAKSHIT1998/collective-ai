// Multi-coordinator support for the app. The app can't run libp2p, so it reads
// the coordinator list that the p2p layer maintains, over HTTPS, and verifies
// every record against the network key it pinned on first contact. A
// coordinator therefore can't steer the app to a server outside the network.
import type { ApiClient } from './api';
import { verifyCoordinatorRecord } from './verify';

export interface KeyPin {
  get(): Promise<string | null>;
  set(key: string): Promise<void>;
}

/** Pins the network key on first contact; refuses a different key afterwards. */
export async function pinnedNetworkKey(api: ApiClient, pin: KeyPin): Promise<string> {
  const known = await pin.get();
  const { coordinator_public_key: live } = await api.networkInfo();
  if (!known) {
    await pin.set(live);
    return live;
  }
  if (known !== live) throw new Error('The coordinator’s network key changed. For your safety the app will not use it.');
  return known;
}

/** Updates the client's alternates from the verified directory; returns the URLs in use. */
export async function refreshCoordinators(api: ApiClient, pinnedKey: string): Promise<string[]> {
  const dir = await api.coordinatorDirectory();
  const urls: string[] = [];
  for (const sr of dir.data) {
    try {
      urls.push(verifyCoordinatorRecord(pinnedKey, sr).url);
    } catch {
      // unsigned, expired or non-https records are ignored
    }
  }
  api.setAlternates(urls);
  return api.coordinators;
}
