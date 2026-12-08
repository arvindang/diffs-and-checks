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
import type { BoardCtx } from "./shared";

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

  const pick = $<HTMLSelectElement>("roundPick");
  const rounds = v.rounds.filter((r) => r.finishedAt != null && r.n <= v.latest).sort((a, b) => b.n - a.n);
  pick.hidden = rounds.length < 2;
  pick.innerHTML = rounds.map((r) => `<option value="${r.n}"${r.n === v.round ? " selected" : ""}>Round ${r.n}${r.n === v.latest ? " (latest)" : ""}</option>`).join("");
  const round = v.rounds.find((r) => r.n === v.round);
  $("roundInfo").innerHTML = v.latest
    ? `Round ${v.round}${v.latest > 1 ? ` of ${v.latest}` : ""}${round?.finishedAt ? ` · ${ago(round.finishedAt, true)}` : ""}${round?.by ? ` · ${escapeHtml(round.by)}` : ""}${round?.summary ? `<p>${escapeHtml(round.summary)}</p>` : ""}${v.imagesPurged ? `<p class="nts">Images were deleted 30 days after the last round. Notes and comments remain.</p>` : ""}`
    : "";

  const cap = v.capturing;
  $("capturing").hidden = !cap;
  if (cap) {
    const got = cap.received.length, planned = cap.planned.length;
    $("capturingText").textContent = `Capturing round ${cap.round}… (${planned ? `${got}/${planned}` : `${got} received`})${cap.task ? ` · ${cap.task}` : ""}`;
  }
  $("readOnly").hidden = !readOnly();
  if (readOnly()) $("readOnly").innerHTML = `<span>Round ${v.round} of ${v.latest} · read-only</span><button class="btn sm primary" data-act="latest">Back to latest</button>`;
}

// ---------- canvas, detail, routing ----------

const canvas = initCanvas({ onOpen: (id) => select([id]) });
const detail = initDetail({
  select: (refs) => select(refs),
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
  notes.fill();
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

/** Side panel: round, PR note and comments on the canvas; flows, note and comments zoomed in. */
function togglePanel(open = $("sidePanel").hidden) {
  $("sidePanel").hidden = !open;
  document.body.classList.toggle("panel-off", !open);
  $("panelBtn").setAttribute("aria-pressed", String(open));
  prefs.set("panel", open);
}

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
const comments = initComments(ctx);
const notes = initNotes(ctx);

document.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const goto = t.closest<HTMLElement>("[data-goto]");
  if (goto) {
    e.preventDefault();
    return select([goto.dataset.goto!]);
  }
  const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
  switch (act) {
    case "back": return select([]);
    case "prev": return step(-1);
    case "next": return step(1);
    case "copy": return copyLink();
    case "link": return copyLink(zoomed ? [zoomed] : []);
    case "comment": return startComment();
    case "board-comment": return comments.startDraft("");
    case "panel": return togglePanel();
    case "fit": return canvas.fit();
    case "zoom-in": return canvas.zoomIn();
    case "zoom-out": return canvas.zoomOut();
    case "latest": return setRound(null);
  }
});
$<HTMLSelectElement>("roundPick").addEventListener("change", (e) => setRound(Number((e.target as HTMLSelectElement).value)));
for (const k of document.querySelectorAll<HTMLElement>("[data-mod-c]")) k.textContent = `${MOD}C`;

/** C: zoomed in, on the selected capture or spot (or the frame); on the canvas, on the whole board. */
function startComment() {
  if (!zoomed) return comments.startDraft("");
  const spot = selection.find((s) => {
    const r = parseRef(s);
    return r && (r.spot || r.side);
  });
  comments.startDraft(spot ?? zoomed);
}

document.addEventListener("keydown", (e) => {
  if (inField(e.target)) return;
  if (comments.key(e)) return void e.preventDefault();
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyC" && !hasTextSelection()) {
    e.preventDefault();
    return copyLink();
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "Escape") {
    if (zoomed) select([]);
    return;
  }
  if (e.shiftKey && e.key !== "+") return;
  if (zoomed && detail.key(e)) return void e.preventDefault();
  switch (e.code) {
    case "KeyJ": case "ArrowRight": if (!zoomed && e.code === "ArrowRight") return; step(1); break;
    case "KeyK": case "ArrowLeft": if (!zoomed && e.code === "ArrowLeft") return; step(-1); break;
    case "KeyC": startComment(); break;
    case "KeyN": togglePanel(); break;
    case "KeyF": if (zoomed) return; canvas.fit(); break;
    case "Equal": case "NumpadAdd": if (zoomed) return; canvas.zoomIn(); break;
    case "Minus": case "NumpadSubtract": if (zoomed) return; canvas.zoomOut(); break;
    default: return;
  }
  e.preventDefault();
});

addEventListener("hashchange", () => select(refsFromHash()));

togglePanel(prefs.get("panel", innerWidth > 900));
if (!boardId) notFound();
else refresh().then(connect);
