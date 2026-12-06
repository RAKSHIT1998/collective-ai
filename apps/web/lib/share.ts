// Public links to things on Collective. Posts are public signed events, so a
// link opens them for anyone, with or without an account. The post id rides
// in the #fragment, so the static host serves one page for every post.
import { HANDLE_RE } from '@core/account';

export const postUrl = (id: string) => `${window.location.origin}/community/post/#${id}`;

/** A public profile link, by username (or key, for people without one). */
export const profileUrl = (handleOrKey: string) => `${window.location.origin}/community/u/#${handleOrKey}`;

/** A sign-up link that makes the new person follow whoever invited them. */
export const inviteUrl = (handle: string) => `${window.location.origin}/community/?signup&ref=${encodeURIComponent(handle)}`;

const REF_KEY = 'collective.web.invitedBy.v1';
/** Remembers the inviter from a ?ref= link until sign-up finishes. */
export function captureInvite() {
  const ref = new URLSearchParams(window.location.search).get('ref');
  if (ref && HANDLE_RE.test(ref)) localStorage.setItem(REF_KEY, ref);
}
export const invitedBy = () => (typeof window === 'undefined' ? null : localStorage.getItem(REF_KEY));
export const clearInvite = () => localStorage.removeItem(REF_KEY);

/** Opens the share sheet, or copies the link. Returns a message to show, if any. */
export async function shareLink(url: string, title: string): Promise<string | null> {
  try {
    if (navigator.share) { await navigator.share({ title, url }); return null; }
    await navigator.clipboard.writeText(url);
    return 'Link copied';
  } catch (e) { return (e as Error)?.name === 'AbortError' ? null : url; }
}
