// The zoomed-out view: every frame as a card on an infinite pan/zoom canvas, with arrows for the flows between them.
// Wheel or trackpad zooms at the cursor (two-finger scroll pans), drag pans, pinch zooms on touch, F fits.
// A click on a card zooms into its diff (board.ts). Modelled on Paths & Points' stage in web/viewer.ts.
import type { BoardView, FrameView } from "../src/collab.ts";
import { $, escapeHtml } from "./host";
import { type Box, CARD_HEAD, type Layout, edgeKey, imageHeight, layout } from "./layout";
import { clamp } from "./shared";

export interface View { x: number; y: number; z: number }

/** The capture a card shows: after at the default viewport, else the loose image, else before. */
export function coverOf(f: FrameView) {
  const vp = f.viewports[0];
  const at = (side: string, v?: string) => f.captures.find((c) => c.side === side && (!v || c.viewport === v));
  return at("after", vp) ?? at("image", vp) ?? at("before", vp) ?? at("after") ?? at("image") ?? at("before") ?? f.captures[0] ?? null;
}

const DIFF_LABEL: Record<FrameView["diff"], string> = { new: "new screen", changed: "changed", same: "no change", image: "image" };
export const diffBadge = (f: FrameView) => `<span class="tag d-${f.diff}" title="Before vs after in this round">${DIFF_LABEL[f.diff]}</span>`;
export const changeBadge = (f: FrameView, round: number) =>
  round > 1 && f.change !== "same" ? `<span class="tag c-${f.change}" title="Versus round ${round - 1}">${f.change === "new" ? `new in r${round}` : `updated in r${round}`}</span>` : "";

export function initCanvas(opts: { onOpen(id: string): void }) {
  const stage = $("stage"), world = $("world"), empty = $("canvasEmpty");
  let view: View = { x: 0, y: 0, z: 1 };
  let lay: Layout | null = null;
  let board: BoardView | null = null;
  let fitted = false;
  let sig = "";

  const apply = () => {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
    stage.style.setProperty("--z", String(view.z));
  };
  function fit(box: Box | null = lay?.bounds ?? null, max = 1.25) {
    if (!box) return;
    const r = stage.getBoundingClientRect();
    const m = r.width < 600 ? 20 : 56;
    view.z = clamp(Math.min((r.width - 2 * m) / box.w, (r.height - 2 * m) / box.h), 0.05, max);
    view.x = (r.width - box.w * view.z) / 2 - box.x * view.z;
    view.y = (r.height - box.h * view.z) / 2 - box.y * view.z;
    apply();
  }
  function zoomAt(factor: number, sx: number, sy: number) {
    const z = clamp(view.z * factor, 0.04, 6);
    const k = z / view.z;
    view.x = sx - (sx - view.x) * k;
    view.y = sy - (sy - view.y) * k;
    view.z = z;
    apply();
  }
  const center = () => {
    const r = stage.getBoundingClientRect();
    return [r.width / 2, r.height / 2] as const;
  };

  // ---------- render ----------

  function cardHtml(f: FrameView, b: Box) {
    const c = coverOf(f);
    const ih = b.h - CARD_HEAD;
    const quiet = f.diff === "same";
    const img = board?.imagesPurged
      ? `<div class="card-purged">Image deleted after 30 days</div>`
      : c ? `<img src="${escapeHtml(c.src)}" alt="" draggable="false" loading="lazy" decoding="async">` : `<div class="card-purged">No capture</div>`;
    return `<div class="card${quiet ? " quiet" : ""}" data-card="${escapeHtml(f.id)}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px" title="${escapeHtml(f.title || f.id)}: click to see the diff">
      <div class="card-head"><div class="card-title"><span>${escapeHtml(f.title || f.id)}</span><span class="ccount" data-ccount="${escapeHtml(f.id)}"></span></div>
      <div class="card-sub"><code>${escapeHtml(f.id)}</code>${diffBadge(f)}${changeBadge(f, board?.round ?? 1)}</div></div>
      <div class="card-img" style="height:${ih}px">${img}</div></div>`;
  }

  function edgesSvg(v: BoardView, l: Layout) {
    const mid = (b: Box) => b.y + CARD_HEAD + (b.h - CARD_HEAD) / 2;
    const paths: string[] = [], labels: string[] = [];
    const seen = new Set<string>();
    for (const e of v.flows) {
      const a = l.boxes.get(e.from), b = l.boxes.get(e.to);
      if (!a || !b || e.from === e.to || seen.has(edgeKey(e))) continue;
      seen.add(edgeKey(e));
      let d: string, lx: number, ly: number;
      if (Math.abs(a.x - b.x) < 1) {
        // same column: loop out to the right
        const x = a.x + a.w, y1 = mid(a), y2 = mid(b), bulge = 70 + Math.abs(y2 - y1) * 0.08;
        d = `M${x} ${y1} C${x + bulge} ${y1} ${x + bulge} ${y2} ${x + 4} ${y2}`;
        lx = x + bulge * 0.75;
        ly = (y1 + y2) / 2;
      } else {
        const fwd = b.x > a.x;
        const x1 = fwd ? a.x + a.w : a.x, y1 = mid(a);
        const x2 = fwd ? b.x - 4 : b.x + b.w + 4, y2 = mid(b);
        const k = Math.max(60, Math.abs(x2 - x1) / 2) * (fwd ? 1 : -1);
        d = `M${x1} ${y1} C${x1 + k} ${y1} ${x2 - k} ${y2} ${x2} ${y2}`;
        lx = (x1 + x2) / 2;
        ly = (y1 + y2) / 2;
      }
      const back = l.back.has(edgeKey(e));
      paths.push(`<path class="edge${back ? " back" : ""}" d="${d}" marker-end="url(#arrow)"><title>${escapeHtml(`${e.from} → ${e.to}${e.label ? `: ${e.label}` : ""}`)}</title></path>`);
      if (e.label) labels.push(`<text class="edge-label" x="${lx}" y="${ly}" text-anchor="middle" dominant-baseline="middle">${escapeHtml(e.label)}</text>`);
    }
    return `<svg class="edges" width="1" height="1" aria-hidden="true"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 0L10 5L0 10z" class="arrowhead"/></marker></defs>${paths.join("")}${labels.join("")}</svg>`;
  }

  function render(v: BoardView) {
    board = v;
    const nodes = v.frames.map((f) => {
      const c = coverOf(f);
      return { id: f.id, aspect: c ? c.h / c.w : 0.625 };
    });
    lay = layout(nodes, v.flows);
    const html = edgesSvg(v, lay) + v.frames.map((f) => cardHtml(f, lay!.boxes.get(f.id)!)).join("");
    if (html !== sig) {
      sig = html;
      world.innerHTML = html;
    }
    empty.hidden = v.frames.length > 0;
    if (!v.frames.length) {
      empty.innerHTML = v.latest === 0
        ? `<p><strong>Nothing captured yet.</strong></p><p>Ask your agent to capture this PR. It connects to <code>${escapeHtml(location.origin)}/mcp</code> and posts rounds here.</p>`
        : v.nothingToSee ? `<p><strong>Nothing to see.</strong></p><p>This PR has no visual surface.</p>` : `<p>No frames in round ${v.round}.</p>`;
    }
    if (!fitted && v.frames.length) {
      fitted = true;
      fit();
    }
  }

  // ---------- input ----------

  const pointers = new Map<number, { x: number; y: number }>();
  let press: { x: number; y: number; vx: number; vy: number; card: string | null; moved: boolean } | null = null;
  let pinch: { d: number; mx: number; my: number } | null = null;
  const pinchState = () => {
    const [a, b] = [...pointers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  };

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stage.setPointerCapture(e.pointerId);
    if (pointers.size === 2) {
      pinch = pinchState();
      press = null;
      return;
    }
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-card]")?.dataset.card ?? null;
    press = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, card, moved: false };
  });
  stage.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) {
      const r = stage.getBoundingClientRect();
      const next = pinchState();
      view.x += next.mx - pinch.mx;
      view.y += next.my - pinch.my;
      zoomAt(next.d / pinch.d, next.mx - r.left, next.my - r.top);
      pinch = next;
      return;
    }
    if (!press) return;
    if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 5) return;
    press.moved = true;
    stage.classList.add("panning");
    view.x = press.vx + e.clientX - press.x;
    view.y = press.vy + e.clientY - press.y;
    apply();
  });
  const up = (e: PointerEvent) => {
    if (!pointers.delete(e.pointerId)) return;
    if (pointers.size < 2) pinch = null;
    stage.classList.remove("panning");
    const p = press;
    press = null;
    if (e.type === "pointerup" && p && !p.moved && p.card && !pointers.size) opts.onOpen(p.card);
  };
  stage.addEventListener("pointerup", up);
  stage.addEventListener("pointercancel", up);
  // Safari's trackpad pinch arrives as gesture* events (and sometimes as ctrl+wheel too). Never let it zoom the
  // page: on the canvas it zooms the canvas; zoomed into a frame it does nothing.
  type GestureLike = Event & { scale: number; clientX: number; clientY: number };
  let gesture: { scale: number; viaWheel: boolean } | null = null;
  const onGesture = (ev: Event) => {
    const e = ev as GestureLike;
    e.preventDefault();
    if (!stage.getClientRects().length || document.body.classList.contains("zoomed") || pointers.size) return;
    if (e.type === "gestureend") return void (gesture = null);
    if (!(e.scale > 0 && Number.isFinite(e.scale))) return;
    if (e.type === "gesturestart" || !gesture) return void (gesture = { scale: e.scale, viaWheel: false });
    const step = clamp(e.scale / gesture.scale, 0.5, 2);
    gesture.scale = e.scale;
    if (gesture.viaWheel) return;
    const r = stage.getBoundingClientRect();
    zoomAt(step, e.clientX - r.left, e.clientY - r.top);
  };
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) addEventListener(type, onGesture, { passive: false });
  // a pinch (ctrl+wheel) anywhere else on the page must not zoom the page either
  addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });

  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.ctrlKey && gesture) gesture.viaWheel = true;
    const r = stage.getBoundingClientRect();
    // a pinch (ctrlKey) or a mouse wheel zooms; a trackpad's two-finger scroll pans
    const mouseWheel = e.deltaMode !== 0 || (e.deltaX === 0 && Math.abs(e.deltaY) >= 40 && Number.isInteger(e.deltaY));
    if (e.ctrlKey || e.metaKey || mouseWheel) {
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)), e.clientX - r.left, e.clientY - r.top);
    } else {
      view.x -= e.deltaX;
      view.y -= e.deltaY;
      apply();
    }
  }, { passive: false });
  addEventListener("resize", () => !fitted || apply());

  return {
    render,
    fit: () => fit(),
    zoomIn: () => zoomAt(1.25, ...center()),
    zoomOut: () => zoomAt(0.8, ...center()),
    /** Canvas order for J/K. */
    order: () => lay?.order ?? [],
    cardEl: (id: string) => world.querySelector<HTMLElement>(`[data-card="${CSS.escape(id)}"]`),
    /** Bring a card into view (after coming back from its diff). */
    reveal(id: string) {
      const b = lay?.boxes.get(id);
      if (!b) return;
      const r = stage.getBoundingClientRect();
      const s = { x: b.x * view.z + view.x, y: b.y * view.z + view.y, w: b.w * view.z, h: b.h * view.z };
      if (s.x < 0 || s.y < 0 || s.x + s.w > r.width || s.y + s.h > r.height) {
        view.x = r.width / 2 - (b.x + b.w / 2) * view.z;
        view.y = r.height / 2 - (b.y + b.h / 2) * view.z;
        apply();
      }
    },
    world,
  };
}
