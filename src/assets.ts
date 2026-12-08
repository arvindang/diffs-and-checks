// Captures (PNG, JPEG): what a file is (by its bytes, not its name or headers), its natural size, its content hash,
// and where it lives in R2 (MEDIA). The Worker never decodes pixels: diffs run in the viewer.

export interface AssetInfo { type: "image/png" | "image/jpeg"; w: number; h: number }

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** The viewer decodes both sides of a capture for the pixel diff (w × h × 4 bytes each), so keep them screen-sized. */
export const MAX_IMAGE_PIXELS = 25_000_000;

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** PNG or JPEG with its natural size; an Error saying why not otherwise (WebP and SVG are refused). */
export function sniffImage(b: Uint8Array): AssetInfo {
  if (b.length < 24) throw new Error("Not an image: the file is too short.");
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG") {
    if (ascii(b, 12, 4) !== "IHDR") throw new Error("Unreadable PNG: no IHDR chunk.");
    return check({ type: "image/png", w: u32be(b, 16), h: u32be(b, 20) });
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
      const len = u16be(b, i + 2);
      // SOF0–SOF15 except DHT (C4), JPG (C8), DAC (CC)
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return check({ type: "image/jpeg", h: u16be(b, i + 5), w: u16be(b, i + 7) });
      }
      i += 2 + len;
    }
    throw new Error("Unreadable JPEG: no frame header.");
  }
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    // resvg-wasm 2.6 (PNG export, render, PDF) can't decode WebP: it would draw blank there
    throw new Error("WebP isn't supported: capture PNG (or JPEG).");
  }
  const head = new TextDecoder().decode(b.subarray(0, 512)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<?xml") || head.includes("<svg")) {
    throw new Error("SVG isn't accepted as a capture (it could carry scripts). Rasterize it to PNG first.");
  }
  throw new Error("Not a PNG or JPEG image.");
}

function check(a: AssetInfo): AssetInfo {
  if (!a.w || !a.h) throw new Error("Unreadable image: zero width or height.");
  if (a.w * a.h > MAX_IMAGE_PIXELS) throw new Error(`Image too large: ${a.w}×${a.h} px (limit ${MAX_IMAGE_PIXELS / 1e6} megapixels). Scale it down first.`);
  return a;
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The content hash: first 24 hex of the bytes' SHA-256. Same bytes, same hash, so unchanged screens carry verdicts over. */
export async function contentHash(b: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", b)).subarray(0, 12));
}

/**
 * The public image id: a hash of the board id and the content hash. Image URLs (/i/<id>.png) go into PR comments,
 * so they must not reveal the board's capability id, and they're per board so a board's images can be deleted alone.
 */
export async function imageId(boardId: string, hash: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`dc-img:${boardId}:${hash}`))).subarray(0, 12));
}

export const imagePath = (id: string, type: string) => `/i/${id}.${type === "image/jpeg" ? "jpg" : "png"}`;

export interface Stored extends AssetInfo {
  hash: string;
  id: string;
  bytes: number;
  existed: boolean;
}

export async function storeImage(media: R2Bucket | undefined, boardId: string, bytes: Uint8Array): Promise<Stored> {
  if (!media) throw new Error("Image storage (R2) isn't configured.");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`Image too large: ${(bytes.length / 1048576).toFixed(1)} MB (limit 8 MB).`);
  const info = sniffImage(bytes);
  const hash = await contentHash(bytes);
  const id = await imageId(boardId, hash);
  const existed = !!(await media.head(`i/${id}`));
  if (!existed) await media.put(`i/${id}`, bytes, { httpMetadata: { contentType: info.type }, customMetadata: { w: String(info.w), h: String(info.h) } });
  return { type: info.type, w: info.w, h: info.h, hash, id, bytes: bytes.length, existed };
}

export async function deleteImages(media: R2Bucket | undefined, ids: string[]): Promise<void> {
  if (!media) return;
  for (let i = 0; i < ids.length; i += 1000) await media.delete(ids.slice(i, i + 1000).map((id) => `i/${id}`));
}

/** Fetch a capture the agent passed as a URL. Only http(s), at most 8 MB. */
export async function fetchImage(url: string): Promise<Uint8Array> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Couldn't read "${url}" as a URL.`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Image URLs must be http or https. Send local files as base64 data, or POST them to the upload endpoint.");
  const res = await fetch(u.toString(), { redirect: "follow" });
  if (!res.ok) throw new Error(`Couldn't fetch the image: HTTP ${res.status}.`);
  const len = Number(res.headers.get("Content-Length") ?? 0);
  if (len > MAX_IMAGE_BYTES) throw new Error("Image too large (limit 8 MB).");
  const b = new Uint8Array(await res.arrayBuffer());
  if (b.length > MAX_IMAGE_BYTES) throw new Error("Image too large (limit 8 MB).");
  return b;
}
