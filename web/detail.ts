// The zoomed-in view: one frame's before | after, with onion skin (O), a pixel-diff overlay (D), viewport tabs (1–3),
// and point/region pins: a click on a capture drops a point, a drag draws a region, in the capture's own pixels.
// Its flows sit beside it; its note and threads are in the Notes and Comments panels.
import type { BoardView, CaptureView, FrameView, Side } from "../src/collab.ts";
import { formatRef, parseRef, type Ref } from "../src/schema.ts";
import { changeBadge, diffBadge } from "./canvas";
import { pct, pixelDiff } from "./diff";
import { $, escapeHtml, prefs } from "./host";
import { clamp } from "./shared";

export type Mode = "side" | "onion" | "diff";

export function initDetail(opts: { select(refs: string[]): void; selection(): string[]; afterRender(): void; onSpot?(ref: string): void }) {
  const root = $("detail"), main = $("dMain"), titleEl = $("dTitle"), tools = $("dTools"), pos = $("dPos"), flowsEl = $("dFlows");
  let mode: Mode = prefs.get<Mode>("mode", "side");
  let onion = prefs.get<number>("onion", 50);
  /** The viewport picked with the tabs or 1–3; frames without it show their first. */
  let globalVp: string | null = prefs.get<string | null>("vp", null);
  const vpOverride = new Map<string, string>();
  let board: BoardView | null = null;
  let frame: FrameView | null = null;
  let order: string[] = [];
  let mainSig = "";

  const capOf = (f: FrameView, vp: string, side: Side) => f.captures.find((c) => c.viewport === vp && c.side === side) ?? null;
  const vpFor = (f: FrameView) => {
    const o = vpOverride.get(f.id);
    if (o && f.viewports.includes(o)) return o;
    if (globalVp && f.viewports.includes(globalVp)) return globalVp;
    return f.viewports[0] ?? "";
  };
  const modeFor = (f: FrameView, vp: string): Mode => (f.kind !== "screen" || mode === "side" || !capOf(f, vp, "before") || !capOf(f, vp, "after") ? "side" : mode);
  const refFor = (f: FrameView, vp: string, side: Side | null, spot: Ref["spot"] = null) =>
    formatRef({ id: f.id, viewport: vp === f.viewports[0] ? null : vp, side: f.kind === "image" || side === "image" ? null : side, spot });

  // ---------- html ----------

  const size = (c: CaptureView) => `<small>${c.w}×${c.h}</small>`;
  const img = (c: CaptureView, cls = "", style = "") =>
    `<img${cls ? ` class="${cls}"` : ""} src="${escapeHtml(c.src)}" width="${c.w}" height="${c.h}" alt="" draggable="false" decoding="async"${style ? ` style="${style}"` : ""}>`;
  function shot(f: FrameView, vp: string, side: Side, c: CaptureView, inner?: string, attrs = "") {
    if (board?.imagesPurged) return `<div class="shot purged"><span>Image deleted after 30 days</span></div>`;
    return `<div class="shot" data-frame="${escapeHtml(f.id)}" data-vp="${escapeHtml(vp)}" data-side="${side}" data-w="${c.w}" data-h="${c.h}" style="aspect-ratio:${c.w}/${c.h}"${attrs}>${inner ?? img(c)}<div class="marks"></div><div class="pins"></div></div>`;
  }
  const figure = (label: string, ref: string, body: string, extra = "") =>
    `<figure class="cap"><figcaption><button class="cap-label" data-ref="${escapeHtml(ref)}" title="Select #${escapeHtml(ref)}">${label}</button>${extra}</figcaption>${body}</figure>`;

  function capsHtml(f: FrameView, vp: string) {
    if (f.kind === "image") {
      const c = capOf(f, vp, "image") ?? f.captures.find((x) => x.viewport === vp) ?? f.captures[0];
      if (!c) return `<p class="empty-note">No image yet.</p>`;
      return `<div class="caps one">${figure(`Image ${size(c)}`, refFor(f, vp, null), shot(f, vp, "image", c))}</div>`;
    }
    const before = capOf(f, vp, "before"), after = capOf(f, vp, "after");
    const m = modeFor(f, vp);
    if (m === "onion" && before && after) {
      const inner = `${img(before, "base", `width:${(before.w / after.w) * 100}%`)}${img(after, "top", `opacity:${onion / 100}`)}`;
      return `<div class="caps one">${figure(`Before under after ${size(after)}`, refFor(f, vp, "after"), shot(f, vp, "after", after, inner, " data-onion"),
        `<label class="onion"><span>Before</span><input type="range" min="0" max="100" value="${onion}" data-act="onion" aria-label="After opacity"><span>After</span></label>`)}</div>`;
    }
    if (m === "diff" && before && after) {
      const inner = `${img(after, "base")}<img class="diff-img" alt="" hidden draggable="false">`;
      const attrs = ` data-diff-before="${escapeHtml(before.src)}" data-diff-after="${escapeHtml(after.src)}" data-diff-key="${before.hash}:${after.hash}"`;
      return `<div class="caps one">${figure(`Pixel diff ${size(after)}`, refFor(f, vp, "after"), shot(f, vp, "after", after, inner, attrs), `<span class="diff-stat">${before.hash === after.hash ? "Identical bytes" : "Comparing…"}</span>`)}</div>`;
    }
    const figs: string[] = [];
    if (before) figs.push(figure(`Before ${size(before)}`, refFor(f, vp, "before"), shot(f, vp, "before", before)));
    if (after) figs.push(figure(`After ${size(after)}${before ? "" : ` <span class="tag d-new">new screen</span>`}`, refFor(f, vp, "after"), shot(f, vp, "after", after)));
    if (!figs.length) return `<p class="empty-note">No capture at ${escapeHtml(vp)}.</p>`;
    return `<div class="caps ${figs.length === 2 ? "two" : "one"}">${figs.join("")}</div>`;
  }

  function render(v: BoardView, id: string, canvasOrder: string[]) {
    board = v;
    order = canvasOrder;
    const f = v.frames.find((x) => x.id === id) ?? null;
    frame = f;
    if (!f) return;
    const vp = vpFor(f);
    const i = order.indexOf(f.id);
    pos.textContent = i >= 0 ? `${i + 1} / ${order.length}` : "";
    titleEl.innerHTML = `<h2>${escapeHtml(f.title || f.id)}</h2><code class="item-id">${escapeHtml(f.id)}</code>${diffBadge(f)}${changeBadge(f, v.round)}`;
    const both = f.kind === "screen" && f.viewports.some((x) => capOf(f, x, "before") && capOf(f, x, "after"));
    tools.innerHTML = `${f.viewports.length > 1
      ? `<div class="tabs" role="group" aria-label="Viewport">${f.viewports.map((x, k) => `<button class="tab" data-act="vp" data-vp="${escapeHtml(x)}" aria-pressed="${x === vp}">${escapeHtml(x)}${k < 3 ? ` <kbd>${k + 1}</kbd>` : ""}</button>`).join("")}</div>`
      : f.viewports[0] ? `<span class="vp-one">${escapeHtml(f.viewports[0])}</span>` : ""}${both && !v.imagesPurged
      ? `<div class="tabs" role="group" aria-label="Compare">${(["side", "onion", "diff"] as Mode[]).map((m) => `<button class="tab" data-mode="${m}" aria-pressed="${modeFor(f, vp) === m}">${m === "side" ? "Side by side" : m === "onion" ? "Onion <kbd>O</kbd>" : "Diff <kbd>D</kbd>"}</button>`).join("")}</div>`
      : ""}`;
    const html = `${f.state ? `<p class="state">${escapeHtml(f.state)}</p>` : ""}${capsHtml(f, vp)}`;
    if (html !== mainSig) {
      mainSig = html;
      main.innerHTML = html;
    }
    const into = v.flows.filter((x) => x.to === f.id), out = v.flows.filter((x) => x.from === f.id);
    const name = (fid: string) => escapeHtml(v.frames.find((x) => x.id === fid)?.title || fid);
    const row = (fid: string, label: string, dir: "from" | "to") =>
      `<li><a href="#${escapeHtml(fid)}" data-goto="${escapeHtml(fid)}">${dir === "from" ? "← " : ""}${name(fid)}${dir === "to" ? " →" : ""}</a>${label ? `<span class="flow-label">${escapeHtml(label)}</span>` : ""}</li>`;
    flowsEl.innerHTML = into.length || out.length
      ? `${into.length ? `<h3 class="side-h">Comes from</h3><ul class="flows">${into.map((x) => row(x.from, x.label, "from")).join("")}</ul>` : ""}${out.length ? `<h3 class="side-h">Goes to</h3><ul class="flows">${out.map((x) => row(x.to, x.label, "to")).join("")}</ul>` : ""}`
      : "";
    drawMarks();
    fillDiffs();
    opts.afterRender();
  }

  function fillDiffs() {
    // Results are cached per pair, so re-applying on every render is cheap and survives partial re-renders.
    for (const el of main.querySelectorAll<HTMLElement>(".shot[data-diff-key]")) {
      pixelDiff(el.dataset.diffBefore!, el.dataset.diffAfter!, el.dataset.diffKey!).then((r) => {
        const stat = el.closest("figure")?.querySelector<HTMLElement>(".diff-stat");
        if (!el.isConnected) return;
        if ("error" in r) {
          if (stat) stat.textContent = r.error, stat.classList.add("warn");
          return;
        }
        const im = el.querySelector<HTMLImageElement>(".diff-img")!;
        im.src = r.url;
        im.hidden = false;
        if (stat) stat.textContent = pct(r);
      });
    }
  }

  // ---------- markers ----------

  function shotFor(r: Ref): HTMLElement | null {
    if (!frame || r.id !== frame.id) return null;
    const vp = r.viewport ?? frame.viewports[0];
    const side = frame.kind === "image" ? "image" : r.side;
    if (!side) return null;
    return main.querySelector<HTMLElement>(`.shot[data-vp="${CSS.escape(vp)}"][data-side="${side}"]`);
  }
  function drawMarks() {
    const sel = opts.selection();
    for (const m of main.querySelectorAll<HTMLElement>(".marks")) m.querySelectorAll(".mark.sel").forEach((x) => x.remove());
    for (const s of sel) {
      const r = parseRef(s);
      if (!r?.spot) continue;
      const el = shotFor(r);
      if (!el) continue;
      const w = Number(el.dataset.w), h = Number(el.dataset.h), p = r.spot;
      el.querySelector(".marks")!.insertAdjacentHTML("beforeend", p.length === 2
        ? `<span class="mark point sel" style="left:${(p[0] / w) * 100}%;top:${(p[1] / h) * 100}%"></span>`
        : `<span class="mark region sel" style="left:${(p[0] / w) * 100}%;top:${(p[1] / h) * 100}%;width:${((p[2] - p[0]) / w) * 100}%;height:${((p[3] - p[1]) / h) * 100}%"></span>`);
    }
    for (const el of main.querySelectorAll<HTMLElement>(".shot")) el.classList.toggle("whole", sel.some((s) => {
      const r = parseRef(s);
      return !!r && !r.spot && !!r.side && shotFor(r) === el;
    }));
    for (const b of main.querySelectorAll<HTMLElement>(".cap-label")) b.classList.toggle("on", sel.includes(b.dataset.ref!));
  }

  /** Make a ref's capture visible: its viewport, and side by side when it's a before. Returns true if that changed anything. */
  function prepare(r: Ref, f: FrameView | undefined): boolean {
    if (!f) return false;
    let changed = false;
    if (r.viewport || r.side || r.spot) {
      const vp = r.viewport ?? f.viewports[0];
      if (vp && vpFor(f) !== vp) vpOverride.set(f.id, vp), (changed = true);
    }
    if (r.side === "before" && mode !== "side") (mode = "side"), (changed = true);
    return changed;
  }

  // ---------- input ----------

  const rerender = () => board && frame && render(board, frame.id, order);
  function setMode(m: Mode) {
    mode = mode === m ? "side" : m;
    prefs.set("mode", mode);
    rerender();
  }
  function setViewport(vp: string) {
    globalVp = vp;
    prefs.set("vp", vp);
    vpOverride.clear();
    // a selected spot on another viewport would vanish: keep just the frame
    if (frame) {
      const f = frame;
      const sel = opts.selection().map((s) => {
        const r = parseRef(s)!;
        return (r.viewport ?? f.viewports[0]) !== vpFor(f) && (r.spot || r.side) ? r.id : s;
      });
      opts.select([...new Set(sel)]);
    }
    rerender();
  }

  let drag: { shot: HTMLElement; x: number; y: number; id: number; band: HTMLElement | null } | null = null;
  const toPx = (shotEl: HTMLElement, cx: number, cy: number): [number, number] => {
    const r = shotEl.getBoundingClientRect();
    const w = Number(shotEl.dataset.w), h = Number(shotEl.dataset.h);
    return [clamp(Math.round(((cx - r.left) / r.width) * w), 0, w), clamp(Math.round(((cy - r.top) / r.height) * h), 0, h)];
  };
  main.addEventListener("pointerdown", (e) => {
    const s = (e.target as HTMLElement).closest<HTMLElement>(".shot[data-frame]");
    if (!s || e.button !== 0 || (e.target as HTMLElement).closest(".pin")) return;
    drag = { shot: s, x: e.clientX, y: e.clientY, id: e.pointerId, band: null };
    if (e.pointerType === "mouse") e.preventDefault();
  });
  addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id || e.pointerType !== "mouse") return;
    if (!drag.band && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
    if (!drag.band) {
      drag.band = document.createElement("span");
      drag.band.className = "mark region band";
      drag.shot.querySelector(".marks")!.append(drag.band);
    }
    const r = drag.shot.getBoundingClientRect();
    const x1 = clamp(Math.min(drag.x, e.clientX) - r.left, 0, r.width), x2 = clamp(Math.max(drag.x, e.clientX) - r.left, 0, r.width);
    const y1 = clamp(Math.min(drag.y, e.clientY) - r.top, 0, r.height), y2 = clamp(Math.max(drag.y, e.clientY) - r.top, 0, r.height);
    Object.assign(drag.band.style, { left: `${(x1 / r.width) * 100}%`, top: `${(y1 / r.height) * 100}%`, width: `${((x2 - x1) / r.width) * 100}%`, height: `${((y2 - y1) / r.height) * 100}%` });
  });
  addEventListener("pointercancel", () => {
    drag?.band?.remove();
    drag = null;
  });
  addEventListener("pointerup", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    d.band?.remove();
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= 5 && !d.band) return; // a touch scroll
    if (!frame) return;
    const a = toPx(d.shot, d.x, d.y), b = toPx(d.shot, e.clientX, e.clientY);
    const spot: Ref["spot"] = d.band ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])] : a;
    const ref = refFor(frame, d.shot.dataset.vp!, d.shot.dataset.side as Side, spot);
    opts.select(e.shiftKey ? [...opts.selection(), ref] : [ref]);
    // a click or a drag on a capture opens a comment on that spot (Shift adds to the selection instead)
    if (!e.shiftKey) opts.onSpot?.(ref);
  });

  root.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const b = t.closest<HTMLElement>("[data-mode], [data-act=vp], .cap-label");
    if (!b) return;
    if (b.dataset.mode) return setMode(b.dataset.mode as Mode);
    if (b.dataset.act === "vp") return setViewport(b.dataset.vp!);
    const ref = b.dataset.ref!;
    opts.select(e.shiftKey ? [...opts.selection(), ref] : [ref]);
  });
  main.addEventListener("input", (e) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.act !== "onion") return;
    onion = Number(t.value);
    prefs.set("onion", onion);
    for (const top of main.querySelectorAll<HTMLElement>(".shot[data-onion] .top")) top.style.opacity = String(onion / 100);
  });

  return {
    render,
    drawMarks,
    shotFor,
    prepare,
    frameId: () => frame?.id ?? null,
    /** O, D, 1–3 and ←/→ on the onion slider. */
    key(e: KeyboardEvent): boolean {
      if (!frame) return false;
      if (e.code === "KeyO") return setMode("onion"), true;
      if (e.code === "KeyD") return setMode("diff"), true;
      if (/^Digit[1-3]$/.test(e.code)) {
        const vp = frame.viewports[Number(e.code.slice(5)) - 1];
        if (vp) setViewport(vp);
        return true;
      }
      return false;
    },
  };
}
