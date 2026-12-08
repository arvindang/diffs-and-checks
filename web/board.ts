// The board page (/b/<id>): one PR's frames on a pan/zoom canvas with the flows between them (zoomed out), and
// one frame's before/after diff (zoomed in). The viewer never authors captures; it looks, comments and links.
// The address bar is always the link: no fragment = the canvas, #<frame>[…] = zoomed into that frame (with any
// capture, point or region refs selected), ?r=<n> the round shown (omitted on the latest), ?c=<thread> an open thread.
import type { BoardMessage, BoardView } from "../src/collab.ts";
import { parseRef } from "../src/schema.ts";
import { initCanvas } from "./canvas";
import { initComments } from "./comments";
import { initDetail } from "./detail";
import { $, HttpError, MOD, ago, api, copyText, escapeHtml, hasTextSelection, inField, prefs, toast } from "./host";
import { initNotes } from "./notes";
import { type BoardCtx, clamp } from "./shared";

const boardId = location.pathname.match(/^\/b\/([a-z0-9]{6,32})\/?$/)?.[1] ?? "";

let view: BoardView | null = null;
let selection: string[] = refsFromHash();
/** The frame zoomed into (shown in #detail), or null on the canvas. */
let zoomed: string | null = null;

// ---------- url ----------

function refsFromHash(): string[] {
  let frag = location.hash.slice(1);
  try {
    frag = decodeURIComponent(frag);
  } catch {}
  return frag.split(",").map((s) => s.trim()).filter((s) => parseRef(s));
}
function wantedRound(): number | null {
  const r = new URLSearchParams(location.search).get("r");
  return r && /^\d+$/.test(r) ? Number(r) : null;
}
function linkFor(refs: string[]) {
  const url = new URL(`/b/${boardId}`, location.origin);
  if (view && view.round !== view.latest) url.searchParams.set("r", String(view.round));
  return url.toString() + (refs.length ? `#${refs.join(",")}` : "");
}
function syncUrl() {
  const url = new URL(location.href);
  url.hash = selection.join(",");
  const s = url.toString();
  if (s !== location.href) history.replaceState(null, "", s.endsWith("#") ? s.slice(0, -1) : s);
}
function setRound(n: number | null) {
  const url = new URL(location.href);
  if (n == null || (view && n === view.latest)) url.searchParams.delete("r");
  else url.searchParams.set("r", String(n));
  history.replaceState(null, "", url.toString());
  refresh();
}
const readOnly = () => !!view && view.round !== view.latest;
const frameById = (id: string) => view?.frames.find((f) => f.id === id) ?? null;

// ---------- header and banners ----------

const PILL: Partial<Record<BoardView["status"], string>> = { empty: "no rounds yet", capturing: "capturing", nothing_to_see: "nothing to see" };

function renderHead() {
  if (!view) return;
  const v = view;
  document.title = `#${v.pr.number} ${v.pr.title} · Diffs & Checks`;
  $("crumb").innerHTML = `${v.repo ? `<a class="crumb-repo" href="/r/${encodeURIComponent(v.repo.id)}" title="Every board in ${escapeHtml(v.repo.name)}">${escapeHtml(v.repo.name)}</a>` : `<span class="crumb-repo">${escapeHtml(v.pr.repo)}</span>`}<span class="crumb-sep">›</span><a class="crumb-pr" href="${escapeHtml(v.pr.url)}" target="_blank" rel="noopener noreferrer" title="Open the PR"><span class="num">#${v.pr.number}</span> ${escapeHtml(v.pr.title)}</a>`;
  $("branch").innerHTML = `<code>${escapeHtml(v.pr.branch)}</code> → <code>${escapeHtml(v.pr.base)}</code>`;
  const pill = PILL[v.status];
  $("statusPill").innerHTML = pill ? `<span class="pill s-${v.status}">${pill}</span>` : "";

  const ver = $("version");
  ver.hidden = !v.latest;
  ver.textContent = v.latest > 1 ? `r${v.round} of ${v.latest}` : `r${v.round}`;
  document.body.classList.toggle("pinned", readOnly());
  renderHistory();

  const cap = v.capturing;
  $("capturing").hidden = !cap;
  if (cap) {
    const got = cap.received.length, planned = cap.planned.length;
    $("capturingText").textContent = `Capturing round ${cap.round}… (${planned ? `${got}/${planned}` : `${got} received`})${cap.task ? ` · ${cap.task}` : ""}`;
  }
  $("readOnly").hidden = !readOnly();
  if (readOnly()) $("readOnly").innerHTML = `<span>Round ${v.round} of ${v.latest} · read-only</span><button class="btn sm primary" data-act="latest" title="Back to the latest round (Esc)"><span class="hide-sm">Back to latest</span><span class="show-sm">Latest</span> <kbd>Esc</kbd></button>`;
}

// ---------- canvas, detail, routing ----------

const canvas = initCanvas({
  // in comment mode a click on a card comments on that frame
  onOpen: (id) => (comments.mode() ? comments.startDraft(id) : select([id])),
  onZoom: (z) => ($("zoomLabel").querySelector(".z")!.textContent = `${Math.round(z * 100)}%`),
});
const detail = initDetail({
  select: (refs) => select(refs),
  // releasing a click or a drag on a capture opens the comment box on that spot or region
  onSpot: (ref) => comments.startDraft(ref),
  selection: () => selection,
  afterRender: () => {
    comments.draw();
    notes.fill();
  },
});

/** Show the canvas or the frame the selection points into, zooming between them. */
function route(animate: boolean) {
  if (!view) return;
  const first = selection[0] ? parseRef(selection[0]) : null;
  const id = first && frameById(first.id) ? first.id : null;
  if (id) {
    for (const s of selection) detail.prepare(parseRef(s)!, frameById(parseRef(s)!.id) ?? undefined);
    const fresh = id !== zoomed;
    const from = zoomed ? null : canvas.cardEl(id)?.getBoundingClientRect() ?? null;
    zoomed = id;
    document.body.classList.add("zoomed");
    $("detail").hidden = false;
    detail.render(view, id, canvas.order());
    if (fresh) $("detail").scrollTop = 0;
    if (animate && from) zoomFrom(from);
  } else if (zoomed) {
    const was = zoomed;
    zoomed = null;
    canvas.reveal(was);
    const to = canvas.cardEl(was)?.getBoundingClientRect() ?? null;
    document.body.classList.remove("zoomed");
    if (animate && to) zoomTo(to);
    else $("detail").hidden = true;
    comments.draw();
  } else comments.draw();
  syncNotes();
}

const reduced = matchMedia("(prefers-reduced-motion: reduce)");
function frameTransform(r: DOMRect) {
  const d = $("detail").getBoundingClientRect();
  const s = r.width / d.width;
  return `translate(${r.left - d.left}px, ${r.top - d.top}px) scale(${s}, ${Math.max(s, r.height / d.height)})`;
}
function zoomFrom(r: DOMRect) {
  if (reduced.matches) return;
  $("detail").animate([{ transform: frameTransform(r), opacity: 0.2, borderRadius: "40px" }, { transform: "none", opacity: 1, borderRadius: "0" }], { duration: 260, easing: "cubic-bezier(.2,.7,.2,1)" });
}
function zoomTo(r: DOMRect) {
  const el = $("detail");
  if (reduced.matches) return void (el.hidden = true);
  const a = el.animate([{ transform: "none", opacity: 1 }, { transform: frameTransform(r), opacity: 0 }], { duration: 220, easing: "cubic-bezier(.4,0,.6,1)" });
  a.onfinish = () => !zoomed && (el.hidden = true);
}

function select(refs: string[]) {
  selection = [...new Set(refs.filter((s) => parseRef(s)))];
  // refs on more than one frame: keep the first frame's
  const id = selection[0] ? parseRef(selection[0])!.id : null;
  selection = selection.filter((s) => parseRef(s)!.id === id);
  syncUrl();
  route(true);
}

function step(dir: 1 | -1) {
  const order = canvas.order();
  if (!order.length) return;
  const i = zoomed ? order.indexOf(zoomed) : -1;
  const next = i < 0 ? order[dir > 0 ? 0 : order.length - 1] : order[(i + dir + order.length) % order.length];
  select([next]);
}

function copyLink(refs = selection) {
  copyText(linkFor(refs), refs.length ? `Copied ${refs.map((s) => `#${s}`).join(", ")}` : "Copied the board link");
}

const isHidden = (id: string) => $(id).hidden !== false;

// ---------- panels: Notes on the left; Comments and History share the right ----------

function setNotes(open: boolean) {
  $("notesPanel").hidden = !open;
  $("notesBtn").setAttribute("aria-pressed", String(open));
  document.body.classList.toggle("notes-open", open);
  prefs.set("notes", open);
  syncNotes();
}
/** The panel's note follows the zoom: the frame's note zoomed in, the PR note on the canvas. */
function syncNotes() {
  const holder = $("panelNote");
  const key = zoomed ?? "";
  if (holder.dataset.note !== key) {
    holder.dataset.note = key;
    delete holder.dataset.sig;
  }
  const f = zoomed ? frameById(zoomed) : null;
  $("notesScope").textContent = f ? f.title || f.id : "PR";
  notes.fill();
}
function setHistory(open: boolean) {
  if (open) comments.setMode(false);
  $("historyPanel").hidden = !open;
  $("historyBtn").setAttribute("aria-pressed", String(open));
  syncRight();
  if (open) {
    renderHistory();
    $("roundList").focus({ preventScroll: true });
  }
}
function syncRight() {
  document.body.classList.toggle("side-open", !$("historyPanel").hidden || comments.mode());
}

function renderHistory() {
  if (!view || isHidden("historyPanel")) return;
  const v = view;
  const rounds = v.rounds.filter((r) => r.finishedAt != null && r.n <= v.latest).sort((a, b) => b.n - a.n);
  $("roundList").innerHTML = rounds.length
    ? rounds.map((r) => `<li class="round${r.n === v.round ? " on" : ""}" role="option" aria-selected="${r.n === v.round}" data-round="${r.n}">
        <div class="r-top"><b>Round ${r.n}</b>${r.n === v.latest ? `<span class="tag">latest</span>` : ""}<span class="grow"></span><span class="r-when">${ago(r.finishedAt!, true)}</span></div>
        ${r.summary ? `<div class="r-sum">${escapeHtml(r.summary)}</div>` : ""}
        <div class="r-by">${escapeHtml(r.by || "agent")}${r.head ? ` · <code>${escapeHtml(r.head.slice(0, 7))}</code>` : ""}</div></li>`).join("")
      + (v.imagesPurged ? `<li class="r-note">Images were deleted 30 days after the last round. Notes and comments remain.</li>` : "")
    : `<li class="r-note">No finished rounds yet. Your agent publishes one with each capture pass.</li>`;
  $("roundList").querySelector(".on")?.scrollIntoView({ block: "nearest" });
}
$("roundList").addEventListener("click", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>("[data-round]");
  if (li) setRound(Number(li.dataset.round));
});
$("roundList").addEventListener("keydown", (e) => {
  if (!view || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
  e.preventDefault();
  e.stopPropagation();
  const ns = view.rounds.filter((r) => r.finishedAt != null && r.n <= view!.latest).map((r) => r.n).sort((a, b) => b - a);
  const i = ns.indexOf(view.round);
  const n = ns[clamp(i + (e.key === "ArrowDown" ? 1 : -1), 0, ns.length - 1)];
  if (n != null && n !== view.round) setRound(n);
});

// ---------- theme ----------

type Theme = "light" | "dark";
const sysDark = matchMedia("(prefers-color-scheme: dark)");
let theme: Theme | null = prefs.get<Theme | null>("theme", null);
const applyTheme = () => {
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
};
function toggleTheme() {
  theme = (theme ?? (sysDark.matches ? "dark" : "light")) === "dark" ? "light" : "dark";
  prefs.set("theme", theme);
  applyTheme();
  toast(theme === "dark" ? "Dark" : "Light", 800);
}
applyTheme();

// ---------- connect, share, view sheet ----------

function closePops() {
  $("connectPop").hidden = true;
  $("connectBtn").setAttribute("aria-expanded", "false");
  document.body.classList.remove("view-open");
  $("viewBtn").setAttribute("aria-expanded", "false");
}
function toggleConnect() {
  const open = $("connectPop").hidden;
  closePops();
  if (!open) return;
  $<HTMLInputElement>("mcpUrl").value = `${location.origin}/mcp`;
  $<HTMLInputElement>("boardUrl").value = linkFor([]);
  $("promptEx").textContent = `${linkFor([])}\nRead my comments on this board and fix what they point at, then capture a new round.`;
  $("connectPop").hidden = false;
  $("connectBtn").setAttribute("aria-expanded", "true");
}
function share() {
  const url = linkFor(selection);
  if (navigator.share) navigator.share({ url, title: document.title }).catch(() => {});
  else copyLink();
}
document.addEventListener("pointerdown", (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest("#connectPop, #connectBtn, #viewSheet, #viewBtn")) closePops();
});

// ---------- data ----------

let loading: Promise<void> | null = null;
let again = false;
let first = true;
async function load() {
  const r = wantedRound();
  let v: BoardView;
  try {
    v = await api<BoardView>(`/api/boards/${boardId}${r != null ? `?r=${r}` : ""}`);
  } catch (err) {
    if ((err as HttpError).status === 404 && !view) return notFound();
    toast((err as Error).message);
    return;
  }
  view = v;
  if (r != null && r === v.latest) setRound(null);
  comments.setAll(v.threads);
  notes.setAll(v.notes);
  renderHead();
  canvas.render(v);
  if (zoomed && !frameById(zoomed)) selection = [];
  route(false);
  if (first) {
    first = false;
    // opened on a frame link: fit the canvas behind it, then show the frame
    if (zoomed) canvas.reveal(zoomed);
  }
}
function refresh(): Promise<void> {
  if (loading) {
    again = true;
    return loading;
  }
  loading = load().finally(() => {
    loading = null;
    if (again) {
      again = false;
      refresh();
    }
  });
  return loading;
}

function notFound() {
  document.body.className = "home";
  document.body.innerHTML = `<main class="home-main"><div class="home-card"><h1>Board not found</h1><p class="lede">Check the link, or ask your agent for the board's link again.</p><p><a href="/">Diffs &amp; Checks</a></p></div></main>`;
}

// ---------- live ----------

let ws: WebSocket | null = null;
let retry = 500;
function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/boards/${boardId}/ws`);
  ws.onopen = () => {
    const wasDown = retry > 500;
    retry = 500;
    $("liveDot").classList.add("live");
    $("liveDot").title = "Live";
    if (wasDown) refresh();
  };
  ws.onclose = () => {
    $("liveDot").classList.remove("live");
    $("liveDot").title = "Reconnecting…";
    setTimeout(connect, (retry = Math.min(retry * 2, 15000)));
  };
  ws.onmessage = (m) => {
    if (m.data === "pong") return;
    let msg: BoardMessage;
    try {
      msg = JSON.parse(m.data);
    } catch {
      return;
    }
    if (!view) return;
    switch (msg.type) {
      case "board":
        refresh();
        if (msg.reason === "round-finished") toast("A new round is in");
        break;
      case "capturing":
        view.capturing = msg.capturing;
        renderHead();
        break;
      case "thread":
        comments.upsert(msg.thread);
        break;
      case "thread-deleted":
        comments.remove(msg.id);
        break;
      case "notes":
        notes.update(msg.notes);
        break;
    }
  };
}
setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 30000);

// ---------- events ----------

const ctx: BoardCtx = {
  boardId,
  view: () => view,
  selection: () => selection,
  select,
  openFrame: () => zoomed,
  shotFor: (r) => (zoomed ? detail.shotFor(r) : null),
  cardEl: (id) => canvas.cardEl(id),
  refresh,
  link: linkFor,
};
const comments = initComments(ctx, {
  // a closed comment (or a discarded draft) takes its box with it: back to the whole frame
  onClose: () => {
    if (zoomed && selection.some((s) => parseRef(s)?.spot)) select([zoomed]);
  },
  // Comments and History share the right side: opening one closes the other
  onMode: (on) => {
    if (on && !isHidden("historyPanel")) {
      $("historyPanel").hidden = true;
      $("historyBtn").setAttribute("aria-pressed", "false");
    }
    syncRight();
  },
});
const notes = initNotes(ctx);

document.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const goto = t.closest<HTMLElement>("[data-goto]");
  if (goto) {
    e.preventDefault();
    return select([goto.dataset.goto!]);
  }
  const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
  const copyId = t.closest<HTMLElement>("[data-copy]")?.dataset.copy;
  if (copyId) return void copyText($<HTMLInputElement>(copyId).value, "Copied");
  switch (act) {
    case "back": return select([]);
    case "prev": return step(-1);
    case "next": return step(1);
    case "copy": return copyLink();
    case "link": return copyLink(zoomed ? [zoomed] : []);
    case "board-comment": return comments.startDraft("");
    case "comments": return comments.setMode(!comments.mode());
    case "notes": return setNotes(isHidden("notesPanel"));
    case "notes-edit": return void notes.edit();
    case "history": return setHistory(isHidden("historyPanel"));
    case "theme": return toggleTheme();
    case "connect": return toggleConnect();
    case "share": return share();
    case "view": {
      const open = !document.body.classList.contains("view-open");
      closePops();
      document.body.classList.toggle("view-open", open);
      $("viewBtn").setAttribute("aria-expanded", String(open));
      return;
    }
    case "fit": return canvas.fit();
    case "zoom-in": return canvas.zoomIn();
    case "zoom-out": return canvas.zoomOut();
    case "zoom-100": return canvas.zoomReset();
    case "latest": return setRound(null);
  }
});
for (const k of document.querySelectorAll<HTMLElement>("[data-mod-c]")) k.textContent = `${MOD}C`;

/** C: with a spot or capture selected, comment on it; otherwise toggle comment mode (click a frame or a spot). */
function startComment() {
  const spot = zoomed ? selection.find((s) => {
    const r = parseRef(s);
    return r && (r.spot || r.side);
  }) : null;
  if (spot && !comments.isOpen()) return comments.startDraft(spot);
  comments.setMode(!comments.mode());
}

/** Esc steps back one layer at a time: a menu, the thread, comment mode, the note being edited, a panel,
 * an earlier round, a spot inside the frame, then the frame itself. */
function escape() {
  if (!$("connectPop").hidden || document.body.classList.contains("view-open")) return closePops();
  if (notes.escape()) return;
  if (comments.escape()) return;
  if (!isHidden("historyPanel")) return setHistory(false);
  if (!isHidden("notesPanel")) return setNotes(false);
  if (readOnly()) return setRound(null);
  if (zoomed && selection.some((s) => s !== zoomed)) return select([zoomed]);
  if (zoomed) select([]);
}

document.addEventListener("keydown", (e) => {
  if (inField(e.target)) return;
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyC" && !hasTextSelection()) {
    e.preventDefault();
    return copyLink();
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "Escape") return void (e.preventDefault(), escape());
  if (e.key === "Enter" && !$("notesPanel").hidden && notes.edit()) return void e.preventDefault();
  if (e.key === "Tab") {
    // on a button or a row Tab moves focus as usual; from the page it steps frames
    if ((e.target as HTMLElement).closest?.("button, a, [tabindex]")) return;
    e.preventDefault();
    return step(e.shiftKey ? -1 : 1);
  }
  if (e.shiftKey) {
    if (e.code === "KeyC") comments.toggleResolved();
    else if (e.code === "Digit1" && !zoomed) canvas.fit();
    else if (e.code === "Digit0" && !zoomed) canvas.zoomReset();
    else if (e.code === "Equal" && !zoomed) canvas.zoomIn();
    else return;
    return void e.preventDefault();
  }
  if (zoomed && detail.key(e)) return void e.preventDefault();
  switch (e.code) {
    case "KeyJ": case "ArrowRight": if (!zoomed && e.code === "ArrowRight") return; step(1); break;
    case "KeyK": case "ArrowLeft": if (!zoomed && e.code === "ArrowLeft") return; step(-1); break;
    case "KeyC": startComment(); break;
    case "KeyN": setNotes(isHidden("notesPanel")); break;
    case "KeyH": setHistory(isHidden("historyPanel")); break;
    case "KeyT": toggleTheme(); break;
    case "KeyF": if (zoomed) return; canvas.fit(); break;
    case "Equal": case "NumpadAdd": if (zoomed) return; canvas.zoomIn(); break;
    case "Minus": case "NumpadSubtract": if (zoomed) return; canvas.zoomOut(); break;
    default: return;
  }
  e.preventDefault();
});

addEventListener("hashchange", () => select(refsFromHash()));

setNotes(prefs.get("notes", false));
if (!boardId) notFound();
else refresh().then(connect);
