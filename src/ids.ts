const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Random id from a-z0-9. Board and repo ids are long enough to act as capability URLs pre-auth. */
export function randomId(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export const newBoardId = () => randomId(14);
export const newRepoId = () => randomId(14);
export const newLockToken = () => randomId(20);
export const newThreadId = () => randomId(10);
export const newCommentId = () => randomId(10);

export interface ParsedLink {
  kind: "board" | "repo";
  id: string;
  /** Refs from the #fragment, as written (see src/schema.ts). */
  refs: string[];
  /** ?r=<n>: the round the person was looking at when they copied the link. */
  round?: number;
  /** ?c=<thread>: a comment thread. */
  commentId?: string;
}

/**
 * Accepts any of:
 *   https://host/b/<board>[?r=<n>][#<ref>,<ref>,…]
 *   https://host/b/<board>?c=<thread>
 *   https://host/r/<repo>
 *   <board>  |  <board>#<ref>,…
 */
export function parseLink(input: string): ParsedLink | null {
  const s = String(input ?? "").trim();
  const m = s.match(/(?:^|\/([br])\/)([a-z0-9]{14})\/?(\?[^#\s]*)?(?:#(\S*))?$/);
  if (!m) return null;
  const r = m[3]?.match(/[?&]r=(\d+)/)?.[1];
  const c = m[3]?.match(/[?&]c=([a-z0-9]{6,32})/)?.[1];
  let frag = m[4] ?? "";
  try {
    frag = decodeURIComponent(frag);
  } catch {}
  const refs = frag.split(",").map((x) => x.trim()).filter(Boolean);
  return { kind: m[1] === "r" ? "repo" : "board", id: m[2], refs, ...(r ? { round: Number(r) } : {}), ...(c ? { commentId: c } : {}) };
}

export const links = (origin: string) => ({
  board: (id: string) => `${origin}/b/${id}`,
  repo: (id: string) => `${origin}/r/${id}`,
  refs: (id: string, refs: string[], round?: number) => `${origin}/b/${id}${round ? `?r=${round}` : ""}${refs.length ? `#${refs.join(",")}` : ""}`,
  comment: (id: string, threadId: string) => `${origin}/b/${id}?c=${threadId}`,
  image: (path: string) => `${origin}${path}`,
});
