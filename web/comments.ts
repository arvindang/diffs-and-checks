// Comments: threads pinned to refs (a spot or region on a capture, a capture, a frame, or "" for the whole board).
// Zoomed in, threads with a spot show as numbered pins on the capture; on the canvas each card shows its open-thread count.
// Comment mode is the right panel (#commentsPanel): Open/Resolved threads, scoped to the zoomed frame.
// Popover keys as in Divs & Spans: ↵ posts, ⇧↵ new line, ⌘↵ posts then resolves (or reopens), Esc closes.
import type { Thread, ThreadComment } from "../src/collab.ts";
import { parseRef } from "../src/schema.ts";
import { $, MOD, ago, api, authorColor, commenter, ensureName, escapeHtml, renameCommenter, toast } from "./host";
import { type BoardCtx, clamp } from "./shared";

interface Draft { ref: string; round: number }
type Active = { id: string } | { draft: Draft } | null;

const initials = (c: { authorKind: string; authorName: string }) =>
  c.authorKind === "agent" ? "✦" : c.authorName.split(/\s+/).map((w) => w[0] ?? "").join("").slice(0, 2).toUpperCase() || "?";
const avatar = (c: { authorKind: string; authorId: string; authorName: string }) =>
  `<span class="av" style="--c:${c.authorKind === "agent" ? "var(--accent)" : authorColor(c.authorId)}">${escapeHtml(initials(c))}</span>`;
const refLabel = (ref: string) => (ref ? `#${ref}` : "whole board");

type Filter = "open" | "resolved";

export function initComments(ctx: BoardCtx, hooks: { onMode(on: boolean): void; onClose?(): void }) {
  const pop = $("thread"), panel = $("commentsPanel");
  const list = $("commentsList"), scopeEl = $("commentsScope");
  const nameInput = panel.querySelector<HTMLInputElement>("input[name=me]")!;
  const count = $("commentCount"), btn = $("commentBtn");
  const form = pop.querySelector("form")!;
  const ta = form.querySelector("textarea")!;
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;

  const threads = new Map<string, Thread>();
  let on = false;
  let filter: Filter = "open";
  /** "Show all" drops the zoomed frame's scope until the zoom changes. */
  let scopeAll = false, scopeFrame: string | null = null;
  let active: Active = null;
  let wanted = new URLSearchParams(location.search).get("c");
  const base = `/api/boards/${ctx.boardId}/comments`;
  const author = () => {
    const me = ensureName();
    return { id: me.id, name: me.name, secret: me.secret };
  };
  /** Accepts a Thread or {thread}. */
  const asThread = (r: unknown) => ((r as { thread?: Thread }).thread ?? r) as Thread;

  const activeId = () => (active && "id" in active ? active.id : null);
  const visible = (t: Thread) => t.comments.length > 0 && (t.status === "open" || (on && filter === "resolved") || t.id === activeId());
  /** Where a thread points now: a ref, "" for the board, or null when its target was removed. */
  const where = (t: Thread): string | null => (t.target.status === "removed" || t.target.status === "unknown" ? null : (t.target.ref ?? t.anchor.ref));
  const frameOf = (t: Thread) => {
    const w = where(t);
    return w ? (parseRef(w)?.id ?? null) : null;
  };
  const numbers = () => new Map([...threads.values()].sort((a, b) => a.createdAt - b.createdAt).map((t, i) => [t.id, i + 1]));

  const setUrlThread = (id: string | null) => {
    const url = new URL(location.href);
    if (id) url.searchParams.set("c", id);
    else url.searchParams.delete("c");
    history.replaceState(null, "", url.toString());
  };
  const linkTo = (t: Thread) => {
    const url = new URL(ctx.link([]));
    url.searchParams.set("c", t.id);
    const w = where(t);
    return url.toString() + (w ? `#${w}` : "");
  };

  // ---------- pins and counts ----------

  /** A pin on the capture showing the ref's spot; false when that capture isn't on screen. */
  function pinAt(ref: string, html: string, cls: string, id: string, title: string): boolean {
    const r = parseRef(ref);
    if (!r?.spot) return false;
    const shot = ctx.shotFor(r);
    if (!shot) return false;
    const w = Number(shot.dataset.w), h = Number(shot.dataset.h);
    const [x, y] = r.spot.length === 2 ? r.spot : [r.spot[2], r.spot[1]];
    shot.querySelector(".pins")!.insertAdjacentHTML(
      "beforeend",
      `<button class="pin ${cls}" data-thread="${id}" style="left:${(x / w) * 100}%;top:${(y / h) * 100}%" title="${escapeHtml(title)}">${html}</button>`,
    );
    return true;
  }

  function draw() {
    for (const el of document.querySelectorAll(".shot .pins, [data-ccount]")) el.innerHTML = "";
    for (const el of document.querySelectorAll(".mark.thread")) el.remove();
    const n = numbers();
    const cur = activeId();
    const perFrame = new Map<string, number>();
    for (const t of threads.values()) {
      const fid = frameOf(t);
      if (fid && t.status === "open" && t.comments.length) perFrame.set(fid, (perFrame.get(fid) ?? 0) + 1);
      if (!visible(t)) continue;
      const w = where(t);
      if (w) pinAt(w, `<i>${n.get(t.id)}</i>`, `${t.status}${t.id === cur ? " active" : ""}`, t.id, `${t.comments[0].authorName}: ${t.comments[0].body.slice(0, 80)}`);
    }
    for (const [fid, k] of perFrame) {
      const el = document.querySelector(`[data-ccount="${CSS.escape(fid)}"]`);
      if (el) el.innerHTML = `<span class="cc" title="${k} open comment${k === 1 ? "" : "s"}">${k}</span>`;
    }
    const d = active && "draft" in active ? active.draft : null;
    if (d) pinAt(d.ref, "<i>+</i>", "draft active", "draft", "New comment");
    // the active thread's region, so you see exactly what it points at
    const t = cur ? threads.get(cur) : null;
    const pr = t && where(t) ? parseRef(where(t)!) : null;
    if (pr?.spot?.length === 4) {
      const shot = ctx.shotFor(pr);
      if (shot) {
        const w = Number(shot.dataset.w), h = Number(shot.dataset.h), s = pr.spot;
        shot.querySelector(".marks")!.insertAdjacentHTML("beforeend", `<span class="mark region thread" style="left:${(s[0] / w) * 100}%;top:${(s[1] / h) * 100}%;width:${((s[2] - s[0]) / w) * 100}%;height:${((s[3] - s[1]) / h) * 100}%"></span>`);
      }
    }
    drawLists();
    placePopover();
  }

  document.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest(".pin")) e.stopPropagation();
  }, true);
  document.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".pin");
    if (!el || el.dataset.thread === "draft") return;
    e.stopPropagation();
    open(el.dataset.thread!);
  }, true);

  // ---------- popover ----------

  function anchorEl(): HTMLElement | null {
    if (!active) return null;
    const pin = document.querySelector<HTMLElement>(`.pin[data-thread="${"draft" in active ? "draft" : active.id}"]`);
    if (pin) return pin;
    const ref = "draft" in active ? active.draft.ref : where(threads.get(active.id)!);
    const r = ref ? parseRef(ref) : null;
    if (r && ctx.openFrame() === r.id) return (r.side ? ctx.shotFor(r) : null) ?? $("dMain");
    if (r && !ctx.openFrame()) return ctx.cardEl(r.id);
    return null;
  }

  /** The free strip between the open side panels. */
  function bounds() {
    let left = 0, right = innerWidth;
    for (const el of document.querySelectorAll<HTMLElement>(".side-panel:not([hidden])")) {
      const r = el.getBoundingClientRect();
      if (!r.width) continue;
      if (el.classList.contains("left")) left = Math.max(left, r.right);
      else right = Math.min(right, r.left);
    }
    return { left, right };
  }

  function placePopover() {
    if (!active || pop.hidden) return;
    // phones: the popover is a bottom sheet (CSS); clear any desktop position
    if (matchMedia("(max-width: 720px)").matches) {
      pop.style.left = pop.style.top = "";
      return;
    }
    const { left, right } = bounds();
    const a = anchorEl()?.getBoundingClientRect();
    const w = pop.offsetWidth || 320, h = pop.offsetHeight || 200;
    const top0 = $("bar").getBoundingClientRect().bottom + 8;
    const maxX = right - w - 12, minX = left + 12;
    let x = maxX, y = top0 + 40;
    const onScreen = a && a.bottom > top0 && a.top < innerHeight && a.right > left && a.left < right;
    if (onScreen) {
      if (a.width < 60) {
        // a pin: beside it
        x = a.right + 10;
        if (x > maxX) x = a.left - w - 10;
        y = a.top - 12;
      } else {
        // a capture or card: beside it when there's room, else over its top right
        x = a.right + 12 <= maxX ? a.right + 12 : Math.min(a.right, right) - w - 12;
        y = Math.max(top0, a.top);
      }
    } else {
      // opened from the list (or nothing to point at): beside the panel, lined up with the clicked row
      const row = list.querySelector<HTMLElement>(`.c-row[data-row="${"draft" in active ? "" : active.id}"]`)?.getBoundingClientRect();
      if (row && row.height) y = row.top;
    }
    x = clamp(x, minX, Math.max(minX, maxX));
    y = clamp(y, top0, Math.max(top0, innerHeight - h - 8));
    // never cover the box it's about: right of it, else left, else below, else above
    const box = regionEl()?.getBoundingClientRect();
    if (box && box.width && x < box.right && x + w > box.left && y < box.bottom && y + h > box.top) {
      const fitsY = (yy: number) => yy >= top0 && yy + h <= innerHeight - 8;
      const ty = clamp(box.top, top0, Math.max(top0, innerHeight - h - 8));
      if (box.right + 10 <= maxX) (x = box.right + 10), (y = ty);
      else if (box.left - w - 10 >= minX) (x = box.left - w - 10), (y = ty);
      else if (fitsY(box.bottom + 10)) (x = clamp(box.left, minX, Math.max(minX, maxX))), (y = box.bottom + 10);
      else if (fitsY(box.top - h - 10)) (x = clamp(box.left, minX, Math.max(minX, maxX))), (y = box.top - h - 10);
    }
    pop.style.left = `${x}px`;
    pop.style.top = `${y}px`;
  }
  /** The region a draft or the open thread points at, when it's a box on screen. */
  const regionEl = () => document.querySelector<HTMLElement>(".mark.region.thread") ?? (active && "draft" in active ? document.querySelector<HTMLElement>(".mark.region.sel") : null);
  document.addEventListener("scroll", placePopover, { passive: true, capture: true });
  addEventListener("resize", placePopover);

  function renderPopover() {
    pop.hidden = !active;
    if (!active) return;
    const me = commenter();
    let head: string, items = "";
    if ("draft" in active) {
      head = `<span class="chip">${escapeHtml(refLabel(active.draft.ref))}</span><span class="grow">New comment</span>`;
    } else {
      const t = threads.get(active.id);
      if (!t) return close();
      const w = where(t);
      const moved = w && w !== t.anchor.ref ? ` → ${w}` : "";
      const gone = t.target.status === "removed" ? " (removed)" : t.target.status === "unknown" ? " (detached)" : "";
      head = `<span class="chip${w == null ? " gone" : ""}" data-act="goto" title="${escapeHtml(t.target.message ?? "Show it")}">${escapeHtml(refLabel(t.anchor.ref) + moved + gone)}</span>
        <span class="grow"></span>
        <button class="btn sm" data-act="${t.status === "open" ? "resolve" : "reopen"}" title="${t.status === "open" ? "Resolve" : "Reopen"} (${MOD}↵ sends what you typed first)">${t.status === "open" ? "Resolve" : "Reopen"}</button>
        <button class="btn sm" data-act="copy" title="Copy a link to this thread">Link</button>`;
      items = t.comments
        .map((c: ThreadComment) => `<div class="item-c">${avatar(c)}<div><div class="meta"><b>${escapeHtml(c.authorName)}</b> <span>${ago(c.createdAt)}</span>${
          c.authorId === me.id ? ` <button class="link" data-act="delete" data-comment="${escapeHtml(c.id)}">Delete</button>` : ""
        }</div><div class="body">${escapeHtml(c.body).replace(/\n/g, "<br>")}</div></div></div>`)
        .join("");
      if (t.anchor.round && t.anchor.round !== ctx.view()?.round) items = `<div class="resolved-by">On round ${t.anchor.round}</div>${items}`;
      if (t.status === "resolved") items += `<div class="resolved-by">Resolved by ${escapeHtml(t.resolvedBy ?? "someone")} · ${ago(t.resolvedAt ?? 0)}</div>`;
    }
    pop.querySelector(".head")!.innerHTML = `${head}<button class="x" data-act="close" title="Close (Esc)">×</button>`;
    pop.querySelector(".items")!.innerHTML = items;
    ta.placeholder = "draft" in active ? "Say what should change…" : "Reply…";
    submit.innerHTML = `<span class="label">Post</span> <kbd>↵</kbd>`;
    form.querySelector<HTMLElement>(".as")!.innerHTML = me.name ? `as <b style="color:${authorColor(me.id)}">${escapeHtml(me.name)}</b>` : "";
    placePopover();
  }

  /** Open a thread; reveal zooms into its frame (or out to the canvas for a board thread). */
  function open(id: string, reveal = false) {
    const t = threads.get(id);
    if (!t) return;
    active = { id };
    setUrlThread(id);
    setMode(true);
    renderPopover();
    const w = where(t);
    if (reveal && w) ctx.select([w]);
    else draw();
  }
  function close() {
    if (!active) return;
    active = null;
    setUrlThread(null);
    pop.hidden = true;
    draw();
    hooks.onClose?.();
  }
  function startDraft(ref: string) {
    const v = ctx.view();
    if (!v) return;
    active = { draft: { ref, round: v.round } };
    setUrlThread(null);
    setMode(true);
    renderPopover();
    draw();
    ta.focus();
  }

  pop.addEventListener("click", async (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!b || !active) return;
    const t = "id" in active ? threads.get(active.id) : null;
    try {
      switch (b.dataset.act) {
        case "close":
          return close();
        case "goto": {
          const w = t ? where(t) : null;
          if (w) ctx.select([w]);
          return;
        }
        case "copy":
          if (t) await navigator.clipboard.writeText(linkTo(t)).then(() => toast("Copied a link to the thread"), () => prompt("Copy this link", linkTo(t)));
          return;
        case "resolve":
        case "reopen":
          return await toggleStatus();
        case "delete":
          if (t && confirm("Delete this comment?")) {
            const r = await api<{ thread?: Thread | null }>(`${base}/${t.id}/${b.dataset.comment}`, "DELETE", { secret: commenter().secret });
            if (r && r.thread) upsert(r.thread);
            else if (t.comments.length <= 1) remove(t.id);
            else upsert({ ...t, comments: t.comments.filter((c) => c.id !== b.dataset.comment) });
          }
          return;
      }
    } catch (err) {
      toast((err as Error).message);
    }
  });

  async function toggleStatus() {
    const t = active && "id" in active ? threads.get(active.id) : null;
    if (!t) return;
    const resolving = t.status === "open";
    upsert(asThread(await api(`${base}/${t.id}`, "PATCH", { status: resolving ? "resolved" : "open", author: author() })));
    if (resolving && !(on && filter === "resolved")) close();
  }

  let sending = false;
  /** Post what's typed (a new thread or a reply); true when it was saved. */
  async function send(): Promise<boolean> {
    const body = ta.value.trim();
    if (!body || !active || sending) return false;
    sending = true;
    submit.disabled = true;
    try {
      if ("draft" in active) {
        const d = active.draft;
        const t = asThread(await api(base, "POST", { ref: d.ref, round: d.round, body, author: author() }));
        ta.value = "";
        upsert(t);
        open(t.id);
      } else {
        upsert(asThread(await api(`${base}/${active.id}`, "POST", { body, author: author() })));
        ta.value = "";
      }
      return true;
    } catch (err) {
      toast((err as Error).message || "Couldn't save the comment");
      return false;
    } finally {
      sending = false;
      submit.disabled = false;
    }
  }
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    send();
  });
  ta.addEventListener("keydown", (e) => {
    // page keys don't fire while typing
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
      // ⌘↵: send what's typed, then resolve (or reopen) the thread; a draft just posts
      e.preventDefault();
      (async () => {
        const wasDraft = !!active && "draft" in active;
        if (ta.value.trim() && !(await send())) return;
        if (!wasDraft) await toggleStatus().catch((err) => toast((err as Error).message));
      })();
    } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape") {
      e.preventDefault();
      ta.blur();
      close();
    }
  });

  // ---------- lists ----------

  function rows(list: Thread[], n: Map<string, number>, empty: string) {
    const cur = activeId();
    return list.length
      ? list
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((t) => {
            const first = t.comments[0];
            const w = where(t);
            const label = w == null ? `${refLabel(t.anchor.ref)} · removed` : w !== t.anchor.ref ? `${refLabel(t.anchor.ref)} → ${refLabel(w)}` : refLabel(w);
            return `<button class="c-row${t.id === cur ? " on" : ""}${t.status === "resolved" ? " done" : ""}" data-row="${t.id}">
              <span class="c-num">${n.get(t.id)}</span><span class="c-main"><span class="c-where${w == null ? " gone" : ""}">${escapeHtml(label)}</span>
              <span class="c-text">${escapeHtml(first.body.slice(0, 140))}</span>
              <span class="c-meta">${escapeHtml(first.authorName)} · ${ago(t.updatedAt)}${t.comments.length > 1 ? ` · ${t.comments.length - 1} repl${t.comments.length === 2 ? "y" : "ies"}` : ""}${t.status === "resolved" ? " · resolved" : ""}</span></span></button>`;
          })
          .join("")
      : `<p class="empty-note">${empty}</p>`;
  }
  function drawLists() {
    const all = [...threads.values()].filter((t) => t.comments.length);
    const counts = { open: all.filter((t) => t.status === "open").length, resolved: all.filter((t) => t.status === "resolved").length };
    count.textContent = String(counts.open);
    count.hidden = !counts.open;
    for (const b of panel.querySelectorAll<HTMLElement>("[data-filter]")) {
      const f = b.dataset.filter as Filter;
      b.setAttribute("aria-pressed", String(f === filter));
      const span = b.querySelector("span");
      if (span) span.textContent = String(counts[f]);
    }
    const fid = ctx.openFrame();
    if (fid !== scopeFrame) (scopeFrame = fid), (scopeAll = false);
    const scoped = !!fid && !scopeAll;
    const name = fid ? (ctx.view()?.frames.find((f) => f.id === fid)?.title || fid) : "";
    scopeEl.hidden = !scoped;
    scopeEl.innerHTML = scoped ? `On <b>${escapeHtml(name)}</b> · <button class="link" data-act="scope-all">Show all</button>` : "";
    if (!on) return;
    const shown = all.filter((t) => t.status === filter && (!scoped || frameOf(t) === fid));
    const empty = filter === "resolved"
      ? "Nothing resolved yet."
      : fid
        ? "Click a spot on a capture, or drag a region, to comment."
        : "Click a frame to comment on it, or + Board comment.";
    list.innerHTML = rows(shown, numbers(), empty);
  }
  panel.addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    const r = el.closest<HTMLElement>("[data-row]");
    if (r) return open(r.dataset.row!, true);
    if (el.closest("[data-act=scope-all]")) {
      scopeAll = true;
      return draw();
    }
    const f = el.closest<HTMLElement>("[data-filter]")?.dataset.filter as Filter | undefined;
    if (f && f !== filter) {
      filter = f;
      draw();
    }
  });
  nameInput.value = commenter().name;
  nameInput.placeholder = "Your name";
  nameInput.addEventListener("change", () => {
    nameInput.value = renameCommenter(nameInput.value).name;
    if (active) renderPopover();
  });
  nameInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" || e.key === "Escape") nameInput.blur();
  });

  // ---------- mode ----------

  function setMode(next: boolean) {
    if (next === on) return;
    on = next;
    panel.hidden = !on;
    btn.setAttribute("aria-pressed", String(on));
    document.body.classList.toggle("commenting", on);
    if (on) nameInput.value = commenter().name;
    else if (active) {
      active = null;
      setUrlThread(null);
      pop.hidden = true;
    }
    hooks.onMode(on);
    draw();
  }

  // ---------- data ----------

  function upsert(t: Thread) {
    threads.set(t.id, t);
    if (activeId() === t.id) renderPopover();
    draw();
  }
  function remove(id: string) {
    threads.delete(id);
    if (activeId() === id) close();
    else draw();
  }
  function setAll(list: Thread[]) {
    threads.clear();
    for (const t of list) threads.set(t.id, t);
    if (active && "id" in active && !threads.has(active.id)) (active = null), (pop.hidden = true);
    if (active && "id" in active) renderPopover();
    draw();
    if (wanted && threads.has(wanted)) {
      const id = wanted;
      wanted = null;
      requestAnimationFrame(() => open(id, true));
    }
  }

  return {
    setAll,
    upsert,
    remove,
    draw: () => {
      nameInput.value = commenter().name;
      draw();
    },
    startDraft,
    isOpen: () => !!active,
    mode: () => on,
    setMode,
    /** Shift+C: switch the panel between Open and Resolved (opening it on Resolved when closed). */
    toggleResolved() {
      if (!on) {
        filter = "resolved";
        setMode(true);
        return;
      }
      filter = filter === "open" ? "resolved" : "open";
      draw();
    },
    /** Esc: close the popover, else leave comment mode. */
    escape(): boolean {
      if (active) close();
      else if (on) setMode(false);
      else return false;
      return true;
    },
  };
}
