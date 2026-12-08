// The ref grammar: how a link points at a frame, one capture, or a spot or region on it.
// Pure (the viewer imports it too).
//
//   settings                         the whole frame (every viewport, both sides); in the viewer, its diff view
//   settings.after                   the after capture at the frame's default (first) viewport
//   settings:mobile.before           the before capture at the mobile viewport
//   settings.after@412x230           one point, in the capture's own pixels
//   settings.after@400x200-560x320   a region, two corners
//   diagram@40x60                    a point on a loose image (image frames have no side)

import type { Side } from "./collab.ts";

export const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export interface Ref {
  id: string;
  viewport: string | null;
  side: "before" | "after" | null;
  /** A point [x,y] or a region [x1,y1,x2,y2] (normalized so x1<=x2, y1<=y2), in capture pixels. */
  spot: [number, number] | [number, number, number, number] | null;
}

const REF_RE = /^([a-z0-9][a-z0-9-]*)(?::([a-z0-9][a-z0-9-]*))?(?:\.(before|after))?(?:@(\d{1,5})x(\d{1,5})(?:-(\d{1,5})x(\d{1,5}))?)?$/;

export function parseRef(s: string): Ref | null {
  const m = String(s ?? "").trim().match(REF_RE);
  if (!m || !ID_RE.test(m[1]) || (m[2] && !ID_RE.test(m[2]))) return null;
  let spot: Ref["spot"] = null;
  if (m[4] !== undefined) {
    const [x1, y1] = [Number(m[4]), Number(m[5])];
    if (m[6] !== undefined) {
      const [x2, y2] = [Number(m[6]), Number(m[7])];
      spot = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
    } else spot = [x1, y1];
  }
  return { id: m[1], viewport: m[2] ?? null, side: (m[3] as Ref["side"]) ?? null, spot };
}

export function formatRef(r: Ref): string {
  let s = r.id;
  if (r.viewport) s += `:${r.viewport}`;
  if (r.side) s += `.${r.side}`;
  if (r.spot) s += r.spot.length === 2 ? `@${r.spot[0]}x${r.spot[1]}` : `@${r.spot[0]}x${r.spot[1]}-${r.spot[2]}x${r.spot[3]}`;
  return s;
}

/** The capture a ref picks on a frame (null side on a screen frame: the whole frame or viewport). */
export const captureSide = (kind: "screen" | "image", r: Ref): Side | null => (kind === "image" ? "image" : r.side);

/** One line for the server instructions and create_board's reply. */
export const REF_DOC = `Refs: <frame> (whole frame, every viewport and side) · <frame>.after or .before (that capture at the frame's first viewport) · <frame>:<viewport>.after · …@<x>x<y> (a point in the capture's own pixels) · …@<x1>x<y1>-<x2>x<y2> (a region). Loose image frames take no side: <frame>@<x>x<y>.`;
