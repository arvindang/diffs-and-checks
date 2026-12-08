// Notes: one PR-wide markdown note per board and one per frame, edited in place. People and agents both write them.
// Saves carry the version they started from, so two editors can't silently overwrite each other (409 → pick).
// Ref links in markdown ([text](#settings.after@412x230), or a link to this board with #refs) select and scroll.
// As in Divs & Spans: double-click the note to edit, ⌘↵ or Esc saves (Esc just stops when nothing changed), Cancel discards.
import type { Notes } from "../src/collab.ts";
import { parseRef } from "../src/schema.ts";
import { $, MOD, HttpError, ago, api, byline, ensureName, escapeHtml, toast } from "./host";
import { renderMarkdown } from "./markdown";
import type { BoardCtx } from "./shared";

interface Editing { key: string; base: number; stale: Notes | null; draft: string; fresh: boolean }

export function initNotes(ctx: BoardCtx) {
  const notes = new Map<string, Notes>();
  let editing: Editing | null = null;
  let saving = false;

  const keyOf = (n: Notes) => n.frame ?? "";
  const path = (key: string) => `/api/boards/${ctx.boardId}/notes${key ? `/${encodeURIComponent(key)}` : ""}`;

  function viewHtml(key: string) {
    const n = notes.get(key);
    const board = key === "";
    if (!n?.body) {
      return board
        ? `<p class="note-empty">No PR note yet: what changed, how to run the branch, known gaps. Your agent reads and writes it too. <button class="link" data-act="note-edit">Write one</button></p>`
        : `<button class="link add-note" data-act="note-edit">Add a note</button>`;
    }
    return `<div class="md">${renderMarkdown(n.body)}</div>
      <div class="note-by">${n.version ? `v${n.version} · ${byline(n.updatedBy, n.updatedByKind)}${n.updatedAt ? ` · ${ago(n.updatedAt, true)}` : ""} · ` : ""}<button class="link" data-act="note-edit">Edit</button></div>`;
  }
  function editHtml(e: Editing) {
    const s = e.stale;
    return `<form class="note-edit">
      ${s ? `<div class="banner">${byline(s.updatedBy, s.updatedByKind)} just saved this note. <button type="button" class="btn sm" data-act="note-theirs">Use theirs</button> <button type="button" class="btn sm" data-act="note-mine">Keep mine</button></div>` : ""}
      <textarea spellcheck="true" rows="${e.key ? 4 : 6}" placeholder="Markdown. Link to frames, spots and checks with [text](#settings.after@412x230)."></textarea>
      <div class="form-row"><button type="button" class="btn sm" data-act="note-cancel">Cancel</button><button type="submit" class="btn sm primary">Save <kbd>${MOD}↵</kbd></button></div>
    </form>`;
  }

  /** Fill every note placeholder on the page (the board's renders them empty). */
  function fill() {
    // a zoom change moved the placeholder off the note being edited: drop the edit when it's unchanged, else keep the draft for when it's back
    if (editing && !dirty() && ![...document.querySelectorAll<HTMLElement>("[data-note]")].some((el) => el.dataset.note === editing!.key)) editing = null;
    for (const el of document.querySelectorAll<HTMLElement>("[data-note]")) {
      const key = el.dataset.note!;
      if (editing?.key === key) {
        const sig = `edit:${key}:${editing.stale?.version ?? ""}`;
        if (el.dataset.sig === sig && el.querySelector("textarea")) continue;
        el.dataset.sig = sig;
        el.innerHTML = editHtml(editing);
        const ta = el.querySelector("textarea")!;
        ta.value = editing.draft;
        if (editing.fresh) {
          editing.fresh = false;
          ta.focus();
        }
        continue;
      }
      const n = notes.get(key);
      const sig = `view:${key}:${n?.version ?? 0}:${n?.body.length ?? 0}:${n?.updatedAt ?? 0}`;
      if (el.dataset.sig === sig) continue;
      el.dataset.sig = sig;
      el.innerHTML = viewHtml(key);
      el.classList.toggle("has", !!n?.body);
      wireLinks(el);
    }
  }

  /** #a,b or a link to this board (/b/<id>[?…][#a,b]) to refs; null for anything else. */
  function refsOf(href: string): string[] | null {
    let frag: string;
    if (href.startsWith("#")) frag = href.slice(1);
    else {
      try {
        const u = new URL(href, location.href);
        if (u.origin !== location.origin || u.pathname.replace(/\/$/, "") !== `/b/${ctx.boardId}`) return null;
        frag = u.hash.slice(1);
      } catch {
        return null;
      }
    }
    try {
      frag = decodeURIComponent(frag);
    } catch {}
    return frag.split(",").map((s) => s.trim()).filter((s) => parseRef(s));
  }
  function wireLinks(root: HTMLElement) {
    for (const a of root.querySelectorAll<HTMLAnchorElement>(".md a[href]")) {
      const refs = refsOf(a.getAttribute("href")!);
      if (!refs) {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        continue;
      }
      a.classList.add("ref");
      a.dataset.refs = refs.join(",");
      a.title = refs.join(", ");
    }
  }

  function edit(key: string) {
    const n = notes.get(key);
    editing = { key, base: n?.version ?? 0, stale: null, draft: n?.body ?? "", fresh: true };
    fill();
  }
  function stop() {
    editing = null;
    fill();
  }
  const dirty = () => !!editing && editing.draft !== (notes.get(editing.key)?.body ?? "");

  async function save() {
    if (!editing || saving) return;
    saving = true;
    const e = editing;
    try {
      const n = await api<Notes>(path(e.key), "PUT", { body: e.draft, baseVersion: e.stale ? e.stale.version : e.base, by: ensureName().name });
      notes.set(keyOf(n), n);
      editing = null;
      toast(e.key ? `Saved the note on ${e.key}` : "Saved the PR note");
    } catch (err) {
      if ((err as HttpError).status === 409) {
        await ctx.refresh();
        const fresh = notes.get(e.key);
        if (editing === e && fresh) e.stale = fresh;
        toast("Someone saved this note while you were editing");
      } else toast((err as Error).message);
    } finally {
      saving = false;
      fill();
    }
  }

  document.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    const ref = t.closest<HTMLAnchorElement>(".md a.ref");
    if (ref) {
      ev.preventDefault();
      const refs = ref.dataset.refs ? ref.dataset.refs.split(",") : [];
      if (refs.length) ctx.select(refs);
      return;
    }
    const b = t.closest<HTMLElement>("[data-act^=note-]");
    const holder = b?.closest<HTMLElement>("[data-note]");
    if (!b || !holder) return;
    const key = holder.dataset.note!;
    switch (b.dataset.act) {
      case "note-edit":
        if (editing && editing.key !== key && dirty() && !confirm("Discard your changes to the other note?")) return;
        return edit(key);
      case "note-cancel":
        if (!dirty() || confirm("Discard your changes to the note?")) stop();
        return;
      case "note-theirs":
        if (editing?.stale) editing = { ...editing, draft: editing.stale.body, base: editing.stale.version, stale: null };
        return fill();
      case "note-mine":
        if (editing?.stale) editing = { ...editing, base: editing.stale.version, stale: null };
        return fill();
    }
  });
  document.addEventListener("submit", (ev) => {
    if (!(ev.target as HTMLElement).matches(".note-edit")) return;
    ev.preventDefault();
    save();
  });
  document.addEventListener("input", (ev) => {
    const ta = ev.target as HTMLTextAreaElement;
    if (editing && ta.matches(".note-edit textarea")) editing.draft = ta.value;
  });
  // capture, so page keys (Esc leaves the panel) don't fire while typing a note
  addEventListener("keydown", (ev) => {
    const ta = ev.target as HTMLElement;
    if (!editing || !ta.matches?.(".note-edit textarea")) return;
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      save();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      escape();
    }
  }, true);
  document.addEventListener("dblclick", (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest("a, button, .note-edit")) return;
    if (t.closest("#panelNote")) startEdit();
  });

  /** Esc while editing: save when changed, else just stop. */
  function escape(): boolean {
    if (!editing) return false;
    if (dirty()) save();
    else stop();
    return true;
  }
  /** Edit the panel note (whichever key #panelNote shows); false when already editing it. */
  function startEdit(): boolean {
    const key = $("panelNote")?.dataset.note;
    if (key == null || editing?.key === key) return false;
    if (editing && dirty() && !confirm("Discard your changes to the other note?")) return false;
    edit(key);
    return true;
  }

  return {
    fill,
    edit: startEdit,
    editing: () => !!editing,
    escape,
    setAll(all: { board: Notes; frames: Notes[] }) {
      notes.clear();
      notes.set("", all.board);
      for (const n of all.frames) notes.set(keyOf(n), n);
    },
    update(n: Notes) {
      const key = keyOf(n);
      if (editing && editing.key === key && n.version > editing.base) editing.stale = n;
      notes.set(key, n);
      fill();
    },
  };
}
