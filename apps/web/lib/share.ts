// Public links to things on Collective. Posts are public signed events, so a
// link opens them for anyone, with or without an account. The post id rides
// in the #fragment, so the static host serves one page for every post.
export const postUrl = (id: string) => `${window.location.origin}/community/post/#${id}`;
