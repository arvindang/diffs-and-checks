// The pixel-diff overlay: the after capture dimmed, with every pixel that differs from the before painted red.
// Runs in the browser (images are same-origin, so canvas reads work); the Worker never decodes images.
// Results are cached per pair of hashes as blob URLs, so re-renders and round switches are free.

export type DiffResult = { url: string; changed: number; total: number } | { error: string };

const cache = new Map<string, Promise<DiffResult>>();

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Couldn't load ${src}`));
    img.src = src;
  });
}

function pixels(img: HTMLImageElement) {
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, c.width, c.height);
}

/** Per-pixel: sum of channel deltas above this counts as changed (ignores PNG/JPEG noise and subpixel AA). */
const THRESHOLD = 40;

async function compute(before: string, after: string): Promise<DiffResult> {
  const [a, b] = await Promise.all([load(before), load(after)]);
  if (a.naturalWidth !== b.naturalWidth || a.naturalHeight !== b.naturalHeight) {
    return { error: `Sizes differ (${a.naturalWidth}×${a.naturalHeight} before, ${b.naturalWidth}×${b.naturalHeight} after), so there's no pixel diff.` };
  }
  const pa = pixels(a), pb = pixels(b);
  const out = new ImageData(pb.width, pb.height);
  const A = pa.data, B = pb.data, O = out.data;
  let changed = 0;
  for (let i = 0; i < B.length; i += 4) {
    const d = Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]) + Math.abs(A[i + 3] - B[i + 3]);
    if (d > THRESHOLD) {
      changed++;
      O[i] = 235; O[i + 1] = 40; O[i + 2] = 40; O[i + 3] = 255;
    } else {
      // dimmed after: grey, faded toward white
      const l = (B[i] * 0.3 + B[i + 1] * 0.59 + B[i + 2] * 0.11) * (B[i + 3] / 255) + 255 * (1 - B[i + 3] / 255);
      const v = 255 - (255 - l) * 0.28;
      O[i] = O[i + 1] = O[i + 2] = v;
      O[i + 3] = 255;
    }
  }
  const c = document.createElement("canvas");
  c.width = out.width;
  c.height = out.height;
  c.getContext("2d")!.putImageData(out, 0, 0);
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
  if (!blob) return { error: "Couldn't draw the diff." };
  return { url: URL.createObjectURL(blob), changed, total: out.width * out.height };
}

export function pixelDiff(before: string, after: string, key: string): Promise<DiffResult> {
  let p = cache.get(key);
  if (!p) {
    p = compute(before, after).catch((e: Error) => ({ error: e.message || "Couldn't compute the diff." }));
    cache.set(key, p);
  }
  return p;
}

export const pct = (r: { changed: number; total: number }) => {
  if (!r.changed) return "No pixels differ";
  const p = (r.changed / r.total) * 100;
  return `${p < 0.1 ? "<0.1" : p.toFixed(p < 10 ? 1 : 0)}% of pixels differ`;
};
