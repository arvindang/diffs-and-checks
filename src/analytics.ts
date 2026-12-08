import type { Env } from "./index.ts";

/**
 * Product analytics in Workers Analytics Engine (dataset diffs_and_checks_events).
 * Every event uses the same columns so one query shape fits all of them:
 *
 *   blob1 event    "tool" | "connect" | "create" | "upload"
 *   blob2 name     tool name · MCP client name · "web"
 *   blob3 doc      hashed board id ("" when there is none)
 *   blob4 actor    MCP client (User-Agent product)
 *   blob5 detail   tool outcome/variant
 *   blob6 country
 *   double1 ms     tool latency
 *   double2        doc bytes written · refs resolved · PNG bytes · image bytes
 *   double3        warnings (render warnings, unknown refs)
 *   index1         hashed board id, so sampling (if it ever kicks in) is per doc
 *
 * Board ids are capability URLs (anyone with one can edit), so they are hashed before they're
 * written. Screen names, refs, check text and images are never recorded: they can say what someone is building.
 */
export interface AnalyticsEvent {
  event: "tool" | "connect" | "create" | "upload";
  name: string;
  docId?: string;
  actor?: string;
  detail?: string;
  country?: string;
  ms?: number;
  size?: number;
  warnings?: number;
}

const hashes = new Map<string, string>();

async function hashDocId(docId: string): Promise<string> {
  let h = hashes.get(docId);
  if (!h) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`dc:${docId}`));
    h = [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hashes.size > 5000) hashes.clear();
    hashes.set(docId, h);
  }
  return h;
}

/** Fire and forget. A missing binding (tests, a fork without the dataset) is a no-op. */
export async function track(env: Env, e: AnalyticsEvent): Promise<void> {
  if (!env.EVENTS) return;
  try {
    const doc = e.docId ? await hashDocId(e.docId) : "";
    env.EVENTS.writeDataPoint({
      blobs: [e.event, e.name, doc, (e.actor ?? "").slice(0, 96), e.detail ?? "", e.country ?? ""],
      doubles: [e.ms ?? 0, e.size ?? 0, e.warnings ?? 0],
      indexes: [doc],
    });
  } catch {}
}

/** "claude-code/1.2.3 (darwin)" → "claude-code". Good enough to tell clients apart in a stateless server. */
export const clientFromUserAgent = (ua: string | null) =>
  (ua ?? "").trim().split(/[\s/]/)[0].toLowerCase().slice(0, 48) || "unknown";

export const countryOf = (request: Request) => (request.cf?.country as string | undefined) ?? "";
