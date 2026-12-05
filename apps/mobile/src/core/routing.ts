// Inference routing policy. The rule that matters: the app never silently
// switches between local and shared execution. When the preferred route is
// unavailable it returns a decision that requires the user to choose.

export type Route = 'local' | 'shared';
export type RoutingPreference = 'local_only' | 'prefer_local' | 'prefer_shared';

export interface RoutingInputs {
  preference: RoutingPreference;
  sharedConsent: boolean; // latest recorded consent
  conversationPrivacy: 'local_only' | 'shared_allowed';
  localModelReady: boolean; // installed + verified + fits in memory
  online: boolean;
  sharedAvailable: boolean; // coordinator reports capacity for the model
  thermalOk: boolean; // device not hot enough to throttle local inference
}

export type Decision =
  | { kind: 'run'; route: Route; reason: string }
  | { kind: 'ask'; options: Route[]; reason: string }
  | { kind: 'blocked'; reason: string; action?: 'download_model' | 'enable_shared' | 'go_online' };

export function decideRoute(i: RoutingInputs): Decision {
  const sharedPermitted = i.preference !== 'local_only' && i.sharedConsent && i.conversationPrivacy === 'shared_allowed';
  const sharedUsable = sharedPermitted && i.online && i.sharedAvailable;
  const localUsable = i.localModelReady && i.thermalOk;

  if (!sharedPermitted) {
    if (localUsable) return { kind: 'run', route: 'local', reason: 'Runs on this device. Nothing leaves your phone.' };
    if (!i.localModelReady) {
      return { kind: 'blocked', reason: 'Download a model to chat privately on this device.', action: 'download_model' };
    }
    return { kind: 'blocked', reason: 'Your device is too warm to run the model right now. Try again in a minute.' };
  }
  if (i.preference === 'prefer_shared') {
    if (sharedUsable) return { kind: 'run', route: 'shared', reason: 'Runs on a shared network worker.' };
    if (localUsable) {
      return { kind: 'ask', options: ['local'], reason: i.online ? 'No shared worker is available right now. Run on this device instead?' : 'You’re offline. Run on this device instead?' };
    }
    return { kind: 'blocked', reason: i.online ? 'No shared worker is available and no local model is installed.' : 'You’re offline and no local model is installed.', action: i.online ? 'download_model' : 'go_online' };
  }
  // prefer_local
  if (localUsable) return { kind: 'run', route: 'local', reason: 'Runs on this device.' };
  if (sharedUsable) {
    return { kind: 'ask', options: ['shared'], reason: i.localModelReady ? 'Your device is too warm. Send this to a shared worker instead?' : 'No local model is installed. Send this to a shared worker instead?' };
  }
  return { kind: 'blocked', reason: 'Download a model to chat on this device.', action: 'download_model' };
}

/** Chooses the largest verified installed model that fits in available memory. */
export function fitsInMemory(requiredRamMb: number, deviceTotalMb: number | null): boolean {
  if (!deviceTotalMb) return true; // unknown: let the runtime decide; load failures are handled
  return requiredRamMb <= deviceTotalMb * 0.6; // leave headroom for the OS and other apps
}
