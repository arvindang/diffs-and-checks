// The repo page (/r/<id>): every board of a repo sorted by what needs you, the run recipe (markdown, editable)
// and the viewport presets the agent captures at. Also the home page's copy button (body.home).
import type { BoardSummary, Notes, RepoView } from "../src/collab.ts";
import { $, HttpError, MOD, ago, api, byline, copyText, ensureName, escapeHtml, prefs, statusPill, toast } from "./host";
import { renderMarkdown } from "./markdown";

// the theme picked on a board (T) applies here too; otherwise the system's
const theme = prefs.get<string | null>("theme", null);
if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;

// ---------- home ----------

if (document.body.classList.contains("home")) {
  const mcp = $<HTMLInputElement>("mcpUrl");
  mcp.value = `${location.origin}/mcp`;
  $("copyMcp").addEventListener("click", () => copyText(mcp.value, "MCP server URL copied"));
  mcp.addEventListener("focus", () => mcp.select());
} else initRepo();

function initRepo() {
  const repoId = decodeURIComponent(location.pathname.match(/^\/r\/([^/?#]+)\/?$/)?.[1] ?? "");
  let repo: RepoView | null = null;
  let editing: { base: number; stale: Notes | null } | null = null;

  const sorted = () => [...(repo?.boards ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);

  function render() {
    if (!repo) return;
    const r = repo;
    document.title = `${r.name} · Diffs & Checks`;
    $("repoName").textContent = r.name;
    const boards = sorted();
    $("boardsMeta").textContent = `${boards.length} board${boards.length === 1 ? "" : "s"}`;
    $("boards").innerHTML = boards.length
      ? boards
          .map((b: BoardSummary) => {
            const bits = [
              b.latest ? `round ${b.latest}` : "no rounds yet",
              `${b.frames} frame${b.frames === 1 ? "" : "s"}`,
              b.changed ? `${b.changed} changed` : "",
              b.openComments ? `${b.openComments} open comment${b.openComments === 1 ? "" : "s"}` : "",
            ].filter(Boolean);
            return `<a class="board-row" href="/b/${encodeURIComponent(b.id)}">
              <span class="br-main"><span class="br-title"><span class="num">#${b.number}</span> ${escapeHtml(b.title)}</span>
              <span class="br-meta"><code>${escapeHtml(b.branch)}</code> · ${bits.join(" · ")}</span></span>
              ${b.status === "ready" ? "" : statusPill(b.status)}<time title="${new Date(b.updatedAt).toLocaleString()}">${ago(b.updatedAt)}</time></a>`;
          })
          .join("")
      : `<p class="empty-note">No boards yet. Your agent creates one per PR with <code>create_board</code>.</p>`;

    $("viewports").innerHTML = r.viewports.length
      ? r.viewports.map((v) => `<li><code>${escapeHtml(v.id)}</code><span>${v.size[0]}×${v.size[1]}</span></li>`).join("")
      : `<li class="empty-note">None set. The agent sets these.</li>`;
    renderRecipe();
  }

  function renderRecipe() {
    if (!repo) return;
    const n = repo.recipe;
    const box = $("recipe");
    if (editing) {
      if (box.querySelector("textarea")) {
        const banner = box.querySelector<HTMLElement>(".banner")!;
        banner.hidden = !editing.stale;
        if (editing.stale) banner.innerHTML = `${byline(editing.stale.updatedBy, editing.stale.updatedByKind)} just saved the recipe. <button type="button" class="btn sm" data-act="theirs">Use theirs</button> <button type="button" class="btn sm" data-act="mine">Keep mine</button>`;
        return;
      }
      box.innerHTML = `<form class="note-edit"><div class="banner" hidden></div>
        <textarea rows="14" spellcheck="true" placeholder="How to run this app, sign in, and what to capture at which viewports. Markdown."></textarea>
        <div class="form-row"><button type="button" class="btn sm" data-act="cancel">Cancel <kbd>Esc</kbd></button><button type="submit" class="btn sm primary">Save <kbd>${MOD}↵</kbd></button></div></form>`;
      const ta = box.querySelector("textarea")!;
      ta.value = n.body;
      ta.focus();
      return;
    }
    box.innerHTML = n.body
      ? `<div class="md">${renderMarkdown(n.body)}</div><div class="note-by">${n.version ? `v${n.version} · ${byline(n.updatedBy, n.updatedByKind)}${n.updatedAt ? ` · ${ago(n.updatedAt, true)}` : ""} · ` : ""}<button class="link" data-act="edit">Edit</button></div>`
      : `<p class="note-empty">No recipe yet: how to run this app and what to capture. Every board in this repo shares it, and your agent reads it before capturing. <button class="link" data-act="edit">Write one</button></p>`;
    for (const a of box.querySelectorAll<HTMLAnchorElement>(".md a[href]")) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  }

  async function save() {
    const ta = $("recipe").querySelector("textarea");
    if (!ta || !editing || !repo) return;
    try {
      const n = await api<Notes>(`/api/repos/${encodeURIComponent(repoId)}/recipe`, "PUT", { body: ta.value, baseVersion: editing.stale ? editing.stale.version : editing.base, by: ensureName().name });
      repo.recipe = n;
      editing = null;
      renderRecipe();
      toast("Saved the recipe");
    } catch (err) {
      if ((err as HttpError).status === 409) {
        const fresh = await api<RepoView>(`/api/repos/${encodeURIComponent(repoId)}`).catch(() => null);
        if (fresh && editing) {
          repo = { ...fresh, recipe: repo.recipe };
          editing.stale = fresh.recipe;
          renderRecipe();
        }
        toast("Someone saved the recipe while you were editing");
      } else toast((err as Error).message);
    }
  }

  const box = $("recipe");
  box.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (!repo) return;
    const ta = box.querySelector("textarea");
    if (act === "edit") {
      editing = { base: repo.recipe.version, stale: null };
      renderRecipe();
    } else if (act === "cancel") {
      if (ta && ta.value !== repo.recipe.body && !confirm("Discard your changes to the recipe?")) return;
      editing = null;
      renderRecipe();
    } else if (act === "theirs" && editing?.stale && ta) {
      ta.value = editing.stale.body;
      repo.recipe = editing.stale;
      editing = { base: editing.stale.version, stale: null };
      renderRecipe();
    } else if (act === "mine" && editing?.stale) {
      repo.recipe = editing.stale;
      editing = { base: editing.stale.version, stale: null };
      renderRecipe();
    }
  });
  box.addEventListener("submit", (e) => {
    e.preventDefault();
    save();
  });
  box.addEventListener("keydown", (e) => {
    if (!(e.target as HTMLElement).matches("textarea")) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      box.querySelector<HTMLElement>("[data-act=cancel]")?.click();
    }
  });

  async function load() {
    try {
      repo = await api<RepoView>(`/api/repos/${encodeURIComponent(repoId)}`);
      render();
    } catch (err) {
      if ((err as HttpError).status === 404 || !repoId) {
        document.body.className = "home";
        document.body.innerHTML = `<main class="home-main"><div class="home-card"><h1>Repo not found</h1><p class="lede">Check the link, or ask your agent for it again.</p><p><a href="/">Diffs &amp; Checks</a></p></div></main>`;
      } else toast((err as Error).message);
    }
  }
  // boards change as agents post rounds; a light poll keeps the list honest without a socket per repo
  setInterval(() => !editing && document.visibilityState === "visible" && load(), 60000);
  load();
}
