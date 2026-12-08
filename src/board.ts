import { DurableObject } from "cloudflare:workers";
import { newCommentId, newLockToken, newThreadId } from "./ids.ts";
import type { Env } from "./index.ts";
import { ID_RE, formatRef, parseRef } from "./schema.ts";
import { type Stored, deleteImages, imagePath } from "./assets.ts";
import {
  type AuthorKind, type BoardMessage, type BoardStatus, type BoardSummary, type BoardView, type CaptureView, type Capturing, type Flow,
  type FrameKind, type FrameView, type Notes, type PrInfo, type RefTarget, type RoundDiff, type RoundInfo, type Side, type Thread, type ThreadStatus, LIMITS,
} from "./collab.ts";

/** How long a start_round claim holds before another session may take the board. Every capture renews it. */
const LOCK_MS = 10 * 60 * 1000;
/** Images are deleted this long after the last round finished; notes and comments stay. */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class ToolError extends Error {}

/** Who wrote a comment. No auth: people are a random id + name kept in their browser, and `secret` lets only that browser delete what it wrote. */
export interface Author {
  id: string;
  name: string;
  kind: AuthorKind;
  secret?: string;
}

export type FlowOp =
  | { op: "set"; flows: { from: string; to: string; label?: string }[] }
  | { op: "add"; from: string; to: string; label?: string }
  | { op: "remove"; from: string; to: string }
  | { op: "rename"; id: string; to: string };

export interface FinishResult {
  round: number;
  /** Versus the previous round. */
  fresh: string[];
  changed: string[];
  same: string[];
  removed: string[];
  renamed: Record<string, string>;
  flows: number;
  warnings: string[];
}

type Row = Record<string, SqlStorageValue>;
interface FrameRow extends Row { round: number; id: string; kind: FrameKind; title: string; state: string; pos: number }
interface CaptureRow extends Row { round: number; frame: string; viewport: string; side: Side; hash: string; img: string; type: string; w: number; h: number; bytes: number; pos: number }
interface FlowRow extends Row { round: number; from_id: string; to_id: string; label: string; pos: number }
interface RoundRow extends Row { n: number; summary: string; by: string; started_at: number; finished_at: number | null; head: string | null; base: string | null }
interface AliasRow extends Row { old_id: string; new_id: string | null; round: number }
interface ThreadRow extends Row { id: string; ref: string; round: number; status: ThreadStatus; resolved_by: string | null; resolved_at: number | null; created_at: number; updated_at: number }
interface CommentRow extends Row { id: string; thread_id: string; author_id: string; author_name: string; author_kind: AuthorKind; author_key: string | null; body: string; created_at: number }
interface NotesRow extends Row { frame: string; body: string; version: number; updated_at: number; updated_by: string; updated_by_kind: AuthorKind }

const cleanText = (s: unknown, max: number, what: string) => {
  const t = String(s ?? "").replace(/\r\n?/g, "\n").trim();
  if (t.length > max) throw new ToolError(`${what} too large: ${t.length} characters (limit ${max}).`);
  return t;
};
const cleanName = (name: string | undefined) => (name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
const cleanAuthor = (a: Author): Author => {
  const name = cleanName(a?.name);
  if (!name || !/^[a-z0-9:_-]{2,48}$/i.test(a?.id ?? "")) throw new ToolError("This needs an author id and name.");
  if (a.kind !== "agent" && !/^[a-z0-9]{24,64}$/i.test(a.secret ?? "")) throw new ToolError("This needs the author's key.");
  return { id: a.id, name, kind: a.kind === "agent" ? "agent" : "person", secret: a.secret };
};
const checkId = (id: string, what: string) => {
  if (!ID_RE.test(id ?? "")) throw new ToolError(`Invalid ${what} id "${id}": use a lowercase slug (a-z, 0-9, -) that says what it is, e.g. settings or checkout-empty.`);
};
const excerpt = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

async function keyHash(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`dc-author:${secret}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A frame's capture set as one comparable string: same string, same images. */
const signature = (caps: CaptureRow[]) => caps.map((c) => `${c.viewport}|${c.side}|${c.hash}`).sort().join(",");

/**
 * One Durable Object per board (one PR). It owns the PR's metadata, every round's frames, captures (hashes and sizes,
 * never bytes) and flows, the comment threads and notes, the capture claim, and the WebSocket fan-out.
 */
export class ReviewBoard extends DurableObject<Env> {
  private sql: SqlStorage;
  private ready: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ready = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'").one().n > 0;
  }

  private createSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rounds (n INTEGER PRIMARY KEY, summary TEXT NOT NULL, by TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, head TEXT, base TEXT);
      CREATE TABLE IF NOT EXISTS frames (round INTEGER NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (round, id));
      CREATE TABLE IF NOT EXISTS captures (
        round INTEGER NOT NULL, frame TEXT NOT NULL, viewport TEXT NOT NULL, side TEXT NOT NULL, hash TEXT NOT NULL, img TEXT NOT NULL, type TEXT NOT NULL,
        w INTEGER NOT NULL, h INTEGER NOT NULL, bytes INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (round, frame, viewport, side)
      );
      CREATE TABLE IF NOT EXISTS flows (round INTEGER NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, label TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (round, from_id, to_id));
      CREATE TABLE IF NOT EXISTS aliases (old_id TEXT PRIMARY KEY, new_id TEXT, round INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, ref TEXT NOT NULL, round INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        resolved_by TEXT, resolved_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL, author_kind TEXT NOT NULL,
        author_key TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS comments_by_thread ON comments (thread_id, created_at);
      CREATE TABLE IF NOT EXISTS notes (frame TEXT PRIMARY KEY, body TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_by_kind TEXT NOT NULL);
    `);
    this.ready = true;
  }

  // ---------- meta ----------

  private meta(key: string): string | null {
    if (!this.ready) return null;
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? row.value : null;
  }
  private setMeta(key: string, value: string | null) {
    if (value === null) this.sql.exec("DELETE FROM meta WHERE key = ?", key);
    else this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  private requireBoard() {
    if (!this.meta("id")) throw new ToolError("Board not found. Check the link, or create one with create_board.");
  }
  private latest(): number {
    return Number(this.meta("latest") ?? 0);
  }
  private openRound(): number | null {
    const v = this.meta("open_round");
    return v ? Number(v) : null;
  }
  private pr(): PrInfo {
    return {
      repo: this.meta("repo_name") ?? "",
      number: Number(this.meta("number") ?? 0),
      title: this.meta("title") ?? "",
      url: this.meta("url") ?? "",
      branch: this.meta("branch") ?? "",
      base: this.meta("base") ?? "",
    };
  }

  async init(input: { id: string; pr: PrInfo; repoId: string | null; nothingToSee: boolean }): Promise<BoardSummary> {
    if (!this.ready) this.createSchema();
    if (!this.meta("id")) {
      const now = String(Date.now());
      this.setMeta("id", input.id);
      this.setMeta("repo_id", input.repoId ?? "");
      this.setMeta("repo_name", input.pr.repo);
      this.setMeta("number", String(input.pr.number));
      this.setMeta("title", input.pr.title);
      this.setMeta("url", input.pr.url);
      this.setMeta("branch", input.pr.branch);
      this.setMeta("base", input.pr.base);
      this.setMeta("nothing_to_see", input.nothingToSee ? "1" : "0");
      this.setMeta("created_at", now);
      this.setMeta("updated_at", now);
      this.setMeta("latest", "0");
    }
    return this.summary();
  }

  async exists(): Promise<boolean> {
    return !!this.meta("id");
  }

  async repoId(): Promise<string | null> {
    this.requireBoard();
    return this.meta("repo_id") || null;
  }

  /** Update PR metadata (the title or branch changed, or it turned out to have nothing to see). */
  async updateMeta(input: Partial<Omit<PrInfo, "repo" | "number">> & { nothingToSee?: boolean }): Promise<BoardSummary> {
    this.requireBoard();
    for (const k of ["title", "url", "branch", "base"] as const) if (input[k] !== undefined) this.setMeta(k, String(input[k]));
    if (input.nothingToSee !== undefined) this.setMeta("nothing_to_see", input.nothingToSee ? "1" : "0");
    this.touch();
    this.broadcast({ type: "board", reason: "meta" });
    await this.notifyRepo();
    return this.summary();
  }

  private touch() {
    this.setMeta("updated_at", String(Date.now()));
  }

  // ---------- reading ----------

  private roundRow(n: number): RoundRow | undefined {
    return this.sql.exec<RoundRow>("SELECT * FROM rounds WHERE n = ?", n).toArray()[0];
  }
  private frameRows(round: number): FrameRow[] {
    return this.sql.exec<FrameRow>("SELECT * FROM frames WHERE round = ? ORDER BY pos", round).toArray();
  }
  private captureRows(round: number): CaptureRow[] {
    return this.sql.exec<CaptureRow>("SELECT * FROM captures WHERE round = ? ORDER BY pos", round).toArray();
  }
  private flowRows(round: number): FlowRow[] {
    return this.sql.exec<FlowRow>("SELECT * FROM flows WHERE round = ? ORDER BY pos", round).toArray();
  }
  private flowsOf(round: number): Flow[] {
    return this.flowRows(round).map((f) => ({ from: f.from_id, to: f.to_id, label: f.label }));
  }
  private idsIn(round: number): Set<string> {
    return new Set(this.frameRows(round).map((f) => f.id));
  }
  private aliasMap(): Map<string, AliasRow> {
    return new Map(this.sql.exec<AliasRow>("SELECT * FROM aliases").toArray().map((a) => [a.old_id, a]));
  }
  /** Renames recorded in a round: old id → new id. */
  private renamesIn(round: number): Record<string, string> {
    const out: Record<string, string> = {};
    for (const a of this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE round = ? AND new_id IS NOT NULL", round).toArray()) out[a.old_id] = a.new_id!;
    return out;
  }

  private captureView(c: CaptureRow): CaptureView {
    return { viewport: c.viewport, side: c.side, src: imagePath(c.img, c.type), hash: c.hash, w: c.w, h: c.h, bytes: c.bytes };
  }

  /** Frames of a round, with captures, and what changed: vs the round before it, and before vs after. */
  private framesView(round: number): FrameView[] {
    const caps = this.captureRows(round);
    const prev = round > 1 ? this.captureRows(round - 1) : [];
    const prevIds = round > 1 ? new Set(this.frameRows(round - 1).map((f) => f.id)) : new Set<string>();
    const back = Object.fromEntries(Object.entries(this.renamesIn(round)).map(([o, n]) => [n, o]));
    return this.frameRows(round).map((f) => {
      const mine = caps.filter((c) => c.frame === f.id);
      const was = back[f.id] ?? f.id;
      const viewports = [...new Set(mine.map((c) => c.viewport))];
      let diff: FrameView["diff"] = "image";
      if (f.kind === "screen") {
        const pairs = viewports.map((vp) => [mine.find((c) => c.viewport === vp && c.side === "before"), mine.find((c) => c.viewport === vp && c.side === "after")]);
        diff = pairs.every(([b]) => !b) ? "new" : pairs.some(([b, a]) => !b || !a || b.hash !== a.hash) ? "changed" : "same";
      }
      return {
        id: f.id,
        kind: f.kind,
        title: f.title,
        state: f.state,
        viewports,
        captures: mine.map((c) => this.captureView(c)),
        change: !prevIds.has(was) ? "new" : signature(prev.filter((c) => c.frame === was)) === signature(mine) ? "same" : "changed",
        diff,
      };
    });
  }

  private openComments(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM threads WHERE status = 'open'").one().n;
  }

  private status(): BoardStatus {
    const latest = this.latest();
    if (this.claim().live && !latest) return "capturing";
    if (!latest || !this.frameRows(latest).length) return this.meta("nothing_to_see") === "1" ? "nothing_to_see" : this.claim().live ? "capturing" : latest ? "ready" : "empty";
    return this.claim().live ? "capturing" : "ready";
  }

  async summary(): Promise<BoardSummary> {
    this.requireBoard();
    const latest = this.latest();
    const frames = latest ? this.framesView(latest) : [];
    return {
      id: this.meta("id")!,
      number: Number(this.meta("number")),
      title: this.meta("title") ?? "",
      branch: this.meta("branch") ?? "",
      status: this.status(),
      latest,
      frames: frames.length,
      changed: frames.filter((f) => f.diff === "changed" || f.diff === "new").length,
      openComments: this.openComments(),
      updatedAt: Number(this.meta("updated_at")),
    };
  }

  private roundInfo(r: RoundRow): RoundInfo {
    return { n: r.n, summary: r.summary, by: r.by, startedAt: r.started_at, finishedAt: r.finished_at, head: r.head, base: r.base };
  }

  /** The board as the viewer and get_board see it, at a finished round (default: the latest). */
  async getView(round?: number): Promise<BoardView> {
    this.requireBoard();
    const latest = this.latest();
    const r = round ?? latest;
    if (r !== 0 && (r > latest || !this.roundRow(r)?.finished_at)) throw new ToolError(`Round ${r} not found: this board's latest finished round is ${latest || "none yet"}.`);
    const notes = this.allNotes();
    return {
      id: this.meta("id")!,
      pr: this.pr(),
      repo: this.meta("repo_id") ? { id: this.meta("repo_id")!, name: this.meta("repo_name") ?? "" } : null,
      nothingToSee: this.meta("nothing_to_see") === "1",
      createdAt: Number(this.meta("created_at")),
      status: this.status(),
      latest,
      round: r,
      rounds: this.sql.exec<RoundRow>("SELECT * FROM rounds WHERE finished_at IS NOT NULL ORDER BY n DESC").toArray().map((x) => this.roundInfo(x)),
      capturing: this.capturing(),
      frames: r ? this.framesView(r) : [],
      flows: r ? this.flowsOf(r) : [],
      threads: this.threadsAll(),
      notes: { board: notes.find((n) => n.frame === null) ?? this.emptyNotes(null), frames: notes.filter((n) => n.frame !== null) },
      imagesPurged: this.meta("purged") === "1",
    };
  }

  /** The open round as the capturing agent sees it: frames and flows so far. */
  async getOpenRound(): Promise<{ round: number; frames: FrameView[]; flows: Flow[] } | null> {
    this.requireBoard();
    const n = this.openRound();
    return n ? { round: n, frames: this.framesView(n), flows: this.flowsOf(n) } : null;
  }

  // ---------- claims and rounds ----------

  private claim() {
    const lock = this.meta("lock");
    const expires = Number(this.meta("lock_expires") ?? 0);
    const live = !!lock && !!this.openRound() && expires > Date.now();
    return { live, lock, task: this.meta("task") ?? "", planned: JSON.parse(this.meta("planned") ?? "[]") as string[], expires };
  }

  private capturing(): Capturing | null {
    const c = this.claim();
    const n = this.openRound();
    if (!c.live || !n) return null;
    return { round: n, task: c.task, planned: c.planned, received: this.frameRows(n).map((f) => f.id), lockExpiresAt: c.expires };
  }

  /** A write during capture: the open round must be this lock's. Renews the claim. */
  private assertLock(lock?: string): number {
    const n = this.openRound();
    const c = this.claim();
    if (!n) throw new ToolError("No round is open. Call start_round first; it returns the lock to pass here.");
    if (!lock) {
      throw new ToolError(
        c.live
          ? `Round ${n} is being captured${c.task ? ` (task: ${c.task})` : ""} and this call didn't pass its lock. If you started it, call again with the lock start_round returned; otherwise it's being captured by another session.`
          : `This call didn't pass its lock. Call start_round to open (or take over) round ${n}.`,
      );
    }
    if (lock !== c.lock) {
      throw new ToolError(
        c.live
          ? `The board is being captured by another session${c.task ? ` (task: ${c.task})` : ""}; the lock you passed isn't the current claim. Its claim expires in ~${Math.ceil((c.expires - Date.now()) / 60000)} min.`
          : "The lock you passed isn't the current claim (it was taken over or the round finished). Call start_round again.",
      );
    }
    this.setMeta("lock_expires", String(Date.now() + LOCK_MS));
    return n;
  }

  private clearClaim() {
    for (const k of ["lock", "lock_expires", "task", "planned", "open_round"]) this.setMeta(k, null);
  }

  /** Delete everything an unfinished round wrote (it was abandoned, or is being restarted). */
  private dropRound(n: number) {
    for (const t of ["frames", "captures", "flows"]) this.sql.exec(`DELETE FROM ${t} WHERE round = ?`, n);
    this.sql.exec("DELETE FROM rounds WHERE n = ?", n);
    // renames recorded in it: undo the alias rows (the old ids are still current in the latest round)
    this.sql.exec("DELETE FROM aliases WHERE round = ?", n);
  }

  async startRound(input: { task: string; planned?: string[]; lock?: string; head?: string; base?: string; by: string; restart?: boolean }): Promise<{
    lock: string; round: number; lockExpiresAt: number; continued: boolean; dropped: boolean; flows: number; previousFrames: string[];
  }> {
    this.requireBoard();
    const c = this.claim();
    const open = this.openRound();
    if (c.live && input.lock !== c.lock) {
      throw new ToolError(`Round ${open} is being captured by another session${c.task ? ` (task: ${c.task})` : ""}. Its claim expires in ~${Math.ceil((c.expires - Date.now()) / 60000)} min.`);
    }
    const planned = (input.planned ?? []).slice(0, LIMITS.framesPerRound).map(String);
    for (const id of planned) checkId(id, "frame");
    const latest = this.latest();
    const previousFrames = latest ? this.frameRows(latest).map((f) => f.id) : [];
    // the same lock again: renew, and update the task and plan
    if (open && input.lock && input.lock === c.lock && !input.restart) {
      const expires = Date.now() + LOCK_MS;
      this.setMeta("lock_expires", String(expires));
      this.setMeta("task", input.task);
      if (input.planned) this.setMeta("planned", JSON.stringify(planned));
      this.broadcast({ type: "capturing", capturing: this.capturing() });
      return { lock: c.lock!, round: open, lockExpiresAt: expires, continued: true, dropped: false, flows: this.flowRows(open).length, previousFrames };
    }
    let dropped = false;
    if (open) {
      this.dropRound(open);
      dropped = true;
    }
    const n = latest + 1;
    const now = Date.now();
    this.sql.exec("INSERT INTO rounds (n, summary, by, started_at, head, base) VALUES (?, '', ?, ?, ?, ?)", n, input.by, now, input.head ?? null, input.base ?? null);
    // flows carry into the new round; the agent edits them with write_flows. Ones whose frames don't come back are dropped at finish.
    this.sql.exec("INSERT INTO flows (round, from_id, to_id, label, pos) SELECT ?, from_id, to_id, label, pos FROM flows WHERE round = ?", n, latest);
    const lock = newLockToken();
    const expires = now + LOCK_MS;
    this.setMeta("open_round", String(n));
    this.setMeta("lock", lock);
    this.setMeta("lock_expires", String(expires));
    this.setMeta("task", input.task);
    this.setMeta("planned", JSON.stringify(planned));
    this.broadcast({ type: "capturing", capturing: this.capturing() });
    this.broadcast({ type: "board", reason: "round-started" });
    return { lock, round: n, lockExpiresAt: expires, continued: false, dropped, flows: this.flowRows(n).length, previousFrames };
  }

  async addCapture(input: {
    lock?: string; frame: string; kind: FrameKind; side: Side; viewport: string; title?: string; state?: string; image: Stored;
  }): Promise<{ round: number; frame: FrameView; replaced: boolean; sameAsPrevious: boolean | null }> {
    this.requireBoard();
    const n = this.assertLock(input.lock);
    checkId(input.frame, "frame");
    checkId(input.viewport, "viewport");
    if (input.kind === "image" ? input.side !== "image" : input.side === "image") throw new ToolError("A screen capture needs side before or after; a loose image (kind image) has no side.");
    const title = cleanText(input.title ?? "", LIMITS.titleChars, "Title");
    const state = cleanText(input.state ?? "", LIMITS.stateChars, "State note");
    const existing = this.sql.exec<FrameRow>("SELECT * FROM frames WHERE round = ? AND id = ?", n, input.frame).toArray()[0];
    if (existing && existing.kind !== input.kind) throw new ToolError(`Frame "${input.frame}" is a ${existing.kind} in this round; it can't also take a ${input.kind} capture.`);
    if (!existing) {
      if (this.frameRows(n).length >= LIMITS.framesPerRound) throw new ToolError(`A round holds at most ${LIMITS.framesPerRound} frames.`);
      const pos = this.sql.exec<{ p: number | null }>("SELECT MAX(pos) AS p FROM frames WHERE round = ?", n).one().p ?? -1;
      this.sql.exec("INSERT INTO frames (round, id, kind, title, state, pos) VALUES (?, ?, ?, ?, ?, ?)", n, input.frame, input.kind, title || input.frame, state, pos + 1);
    } else {
      if (title) this.sql.exec("UPDATE frames SET title = ? WHERE round = ? AND id = ?", title, n, input.frame);
      if (state) this.sql.exec("UPDATE frames SET state = ? WHERE round = ? AND id = ?", state, n, input.frame);
    }
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM captures WHERE round = ?", n).one().n >= LIMITS.capturesPerRound) throw new ToolError(`A round holds at most ${LIMITS.capturesPerRound} captures.`);
    const replaced = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM captures WHERE round = ? AND frame = ? AND viewport = ? AND side = ?", n, input.frame, input.viewport, input.side).one().n > 0;
    const pos = replaced
      ? this.sql.exec<{ pos: number }>("SELECT pos FROM captures WHERE round = ? AND frame = ? AND viewport = ? AND side = ?", n, input.frame, input.viewport, input.side).one().pos
      : (this.sql.exec<{ p: number | null }>("SELECT MAX(pos) AS p FROM captures WHERE round = ?", n).one().p ?? -1) + 1;
    const img = input.image;
    this.sql.exec(
      `INSERT INTO captures (round, frame, viewport, side, hash, img, type, w, h, bytes, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(round, frame, viewport, side) DO UPDATE SET hash = excluded.hash, img = excluded.img, type = excluded.type, w = excluded.w, h = excluded.h, bytes = excluded.bytes`,
      n, input.frame, input.viewport, input.side, img.hash, img.id, img.type, img.w, img.h, img.bytes, pos,
    );
    const latest = this.latest();
    const back = Object.fromEntries(Object.entries(this.renamesIn(n)).map(([o, nw]) => [nw, o]));
    const prev = latest
      ? this.sql.exec<CaptureRow>("SELECT * FROM captures WHERE round = ? AND frame = ? AND viewport = ? AND side = ?", latest, back[input.frame] ?? input.frame, input.viewport, input.side).toArray()[0]
      : undefined;
    this.broadcast({ type: "capturing", capturing: this.capturing() });
    return { round: n, frame: this.framesView(n).find((f) => f.id === input.frame)!, replaced, sameAsPrevious: prev ? prev.hash === img.hash : null };
  }

  /** Check (and renew) a capture lock before the Worker stores an image. */
  async checkLock(lock?: string): Promise<number> {
    this.requireBoard();
    return this.assertLock(lock);
  }

  /** Remove a frame (or one capture of it) from the open round: a capture taken by mistake. */
  async removeCapture(input: { lock?: string; frame: string; viewport?: string; side?: Side }): Promise<{ round: number; removed: number }> {
    this.requireBoard();
    const n = this.assertLock(input.lock);
    let removed = 0;
    if (input.viewport || input.side) {
      const where = ["round = ?", "frame = ?"], args: SqlStorageValue[] = [n, input.frame];
      if (input.viewport) where.push("viewport = ?"), args.push(input.viewport);
      if (input.side) where.push("side = ?"), args.push(input.side);
      removed = this.sql.exec(`DELETE FROM captures WHERE ${where.join(" AND ")}`, ...args).rowsWritten;
      if (!this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM captures WHERE round = ? AND frame = ?", n, input.frame).one().n) {
        this.sql.exec("DELETE FROM frames WHERE round = ? AND id = ?", n, input.frame);
      }
    } else {
      removed = this.sql.exec("DELETE FROM captures WHERE round = ? AND frame = ?", n, input.frame).rowsWritten;
      this.sql.exec("DELETE FROM frames WHERE round = ? AND id = ?", n, input.frame);
    }
    if (!removed) throw new ToolError(`Nothing to remove: frame "${input.frame}" has no such capture in round ${n}.`);
    this.broadcast({ type: "capturing", capturing: this.capturing() });
    return { round: n, removed };
  }

  /** Record a rename in the open round: old links follow it. */
  private recordRename(n: number, from: string, to: string) {
    this.sql.exec("UPDATE aliases SET new_id = ?, round = ? WHERE new_id = ?", to, n, from);
    this.sql.exec(
      "INSERT INTO aliases (old_id, new_id, round) VALUES (?, ?, ?) ON CONFLICT(old_id) DO UPDATE SET new_id = excluded.new_id, round = excluded.round",
      from, to, n,
    );
    this.sql.exec("DELETE FROM aliases WHERE old_id = new_id OR old_id = ?", to);
    // notes follow the rename (threads follow through the alias)
    this.sql.exec("UPDATE notes SET frame = ? WHERE frame = ? AND NOT EXISTS (SELECT 1 FROM notes WHERE frame = ?)", to, from, to);
  }

  async writeFlows(input: { lock?: string; ops: FlowOp[] }): Promise<{ round: number; flows: Flow[]; renamed: Record<string, string>; warnings: string[] }> {
    this.requireBoard();
    const n = this.assertLock(input.lock);
    const frames = new Set(this.frameRows(n).map((f) => f.id));
    let list = this.flowsOf(n);
    const renamed: Record<string, string> = {};
    const problems: string[] = [];
    const key = (f: { from: string; to: string }) => `${f.from}>${f.to}`;
    const clean = (f: { from: string; to: string; label?: string }): Flow => {
      checkId(f.from, "frame");
      checkId(f.to, "frame");
      if (f.from === f.to) throw new ToolError(`a flow goes from one frame to another ("${f.from}" to itself)`);
      return { from: f.from, to: f.to, label: cleanText(f.label ?? "", LIMITS.flowLabelChars, "Flow label").replace(/\n/g, " ") };
    };
    input.ops.forEach((o, i) => {
      try {
        if (o.op === "set") {
          const seen = new Set<string>();
          list = (o.flows ?? []).map((f) => {
            const c = clean(f);
            if (seen.has(key(c))) throw new ToolError(`${c.from} → ${c.to} is listed twice`);
            seen.add(key(c));
            return c;
          });
        } else if (o.op === "add") {
          const c = clean(o);
          const k = list.findIndex((f) => key(f) === key(c));
          if (k >= 0) list[k] = c;
          else list.push(c);
        } else if (o.op === "remove") {
          const k = list.findIndex((f) => f.from === o.from && f.to === o.to);
          if (k < 0) throw new ToolError(`there's no flow ${o.from} → ${o.to}`);
          list.splice(k, 1);
        } else if (o.op === "rename") {
          checkId(o.to, "new");
          if (!frames.has(o.id)) throw new ToolError(`"${o.id}" isn't a frame captured in this round (capture it under its old id first, then rename)`);
          if (frames.has(o.to)) throw new ToolError(`"${o.to}" is already a frame`);
          frames.delete(o.id);
          frames.add(o.to);
          renamed[o.id] = o.to;
          list = list.map((f) => ({ ...f, from: f.from === o.id ? o.to : f.from, to: f.to === o.id ? o.to : f.to }));
        } else throw new ToolError("unknown op");
      } catch (e) {
        problems.push(`ops[${i}] (${(o as { op?: string }).op}): ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    if (list.length > LIMITS.flowsPerRound) problems.push(`a round holds at most ${LIMITS.flowsPerRound} flows`);
    if (problems.length) throw new ToolError(`Invalid edit: ${problems.length} problem${problems.length === 1 ? "" : "s"}. ${problems.join(" · ")} Nothing was saved.`);
    this.sql.exec("DELETE FROM flows WHERE round = ?", n);
    list.forEach((f, i) => this.sql.exec("INSERT INTO flows (round, from_id, to_id, label, pos) VALUES (?, ?, ?, ?, ?)", n, f.from, f.to, f.label, i));
    for (const [from, to] of Object.entries(renamed)) {
      this.sql.exec("UPDATE frames SET id = ? WHERE round = ? AND id = ?", to, n, from);
      this.sql.exec("UPDATE captures SET frame = ? WHERE round = ? AND frame = ?", to, n, from);
      this.recordRename(n, from, to);
    }
    const missing = [...new Set(list.flatMap((f) => [f.from, f.to]).filter((id) => !frames.has(id)))];
    const warnings = missing.length ? [`Not captured yet in this round: ${missing.join(", ")}. Flows to frames that aren't captured by finish_round are dropped.`] : [];
    this.broadcast({ type: "capturing", capturing: this.capturing() });
    return { round: n, flows: list, renamed, warnings };
  }

  /** Publish the open round. */
  async finishRound(input: { lock?: string; summary?: string }): Promise<FinishResult> {
    this.requireBoard();
    const n = this.assertLock(input.lock);
    const prev = this.latest();
    const frames = this.frameRows(n);
    const warnings: string[] = [];
    const renamed = this.renamesIn(n);
    const view = this.framesView(n);
    for (const f of view) if (f.kind === "screen" && !f.captures.some((c) => c.side === "after")) warnings.push(`Frame "${f.id}" has no after capture.`);
    const nowIds = new Set(frames.map((f) => f.id));
    const dangling = this.flowRows(n).filter((f) => !nowIds.has(f.from_id) || !nowIds.has(f.to_id));
    for (const f of dangling) this.sql.exec("DELETE FROM flows WHERE round = ? AND from_id = ? AND to_id = ?", n, f.from_id, f.to_id);
    if (dangling.length) warnings.push(`Dropped flows to frames not captured in this round: ${dangling.map((f) => `${f.from_id} → ${f.to_id}`).join(", ")}.`);
    const prevIds = prev ? this.idsIn(prev) : new Set<string>();
    const renamedFrom = new Set(Object.keys(renamed));
    const removed = [...prevIds].filter((id) => !nowIds.has(id) && !renamedFrom.has(id));
    for (const id of removed) {
      this.sql.exec("UPDATE aliases SET new_id = NULL, round = ? WHERE new_id = ?", n, id);
      this.sql.exec("INSERT INTO aliases (old_id, new_id, round) VALUES (?, NULL, ?) ON CONFLICT(old_id) DO UPDATE SET new_id = NULL, round = excluded.round", id, n);
    }
    // an id that comes back is live again
    for (const id of nowIds) this.sql.exec("DELETE FROM aliases WHERE old_id = ?", id);
    const planned = this.claim().planned.filter((id) => !nowIds.has(id));
    if (planned.length) warnings.push(`Planned but not captured: ${planned.join(", ")}.`);
    if (!frames.length && this.meta("nothing_to_see") !== "1") warnings.push("This round has no frames. If the PR has nothing to show, create_board with nothing_to_see and say so in the board note.");
    const now = Date.now();
    const summary = cleanText(input.summary ?? "", 200, "Summary") || (prev ? `Round ${n}` : "First round");
    this.sql.exec("UPDATE rounds SET finished_at = ?, summary = ? WHERE n = ?", now, summary, n);
    this.setMeta("latest", String(n));
    this.clearClaim();
    this.touch();
    await this.ctx.storage.setAlarm(now + RETENTION_MS);
    this.broadcast({ type: "capturing", capturing: null });
    this.broadcast({ type: "board", reason: "round-finished" });
    await this.notifyRepo();
    return {
      round: n,
      fresh: view.filter((f) => f.change === "new").map((f) => f.id),
      changed: view.filter((f) => f.change === "changed").map((f) => f.id),
      same: view.filter((f) => f.change === "same").map((f) => f.id),
      removed,
      renamed,
      flows: this.flowRows(n).length,
      warnings,
    };
  }

  async diffRounds(from: number, to: number): Promise<RoundDiff> {
    this.requireBoard();
    for (const r of [from, to]) if (!this.roundRow(r)?.finished_at) throw new ToolError(`Round ${r} not found: this board's latest finished round is ${this.latest() || "none yet"}.`);
    const renames: Record<string, string> = {};
    for (let r = from + 1; r <= to; r++) {
      for (const [o, nw] of Object.entries(this.renamesIn(r))) {
        const root = Object.keys(renames).find((k) => renames[k] === o);
        if (root) renames[root] = nw;
        else renames[o] = nw;
      }
    }
    const fwd = (id: string) => renames[id] ?? id;
    const back = Object.fromEntries(Object.entries(renames).map(([o, nw]) => [nw, o]));
    const fa = this.captureRows(from), fb = this.captureRows(to);
    const A = new Set(this.frameRows(from).map((f) => fwd(f.id))), B = new Set(this.frameRows(to).map((f) => f.id));
    const frames = { added: [] as string[], removed: [] as string[], changed: [] as string[], same: [] as string[] };
    for (const id of B) {
      if (!A.has(id)) frames.added.push(id);
      else (signature(fa.filter((c) => c.frame === (back[id] ?? id))) === signature(fb.filter((c) => c.frame === id)) ? frames.same : frames.changed).push(id);
    }
    for (const id of A) if (!B.has(id)) frames.removed.push(id);
    const flA = this.flowsOf(from).map((f) => ({ ...f, from: fwd(f.from), to: fwd(f.to) })), flB = this.flowsOf(to);
    const k = (f: Flow) => `${f.from}>${f.to}`;
    const ka = new Set(flA.map(k)), kb = new Set(flB.map(k));
    return { from, to, frames, flows: { added: flB.filter((f) => !ka.has(k(f))), removed: flA.filter((f) => !kb.has(k(f))) }, renamed: renames };
  }

  // ---------- refs and comments ----------

  /** Why a ref doesn't fit a round, or null when it does. "" is the whole board. */
  private refProblemIn(round: number, raw: string): string | null {
    if (raw === "") return null;
    const r = parseRef(raw);
    if (!r) return `"${raw}" is not a ref`;
    const frame = this.sql.exec<FrameRow>("SELECT * FROM frames WHERE round = ? AND id = ?", round, r.id).toArray()[0];
    if (!frame) return `"${r.id}" isn't a frame in round ${round}`;
    if (frame.kind === "image" && r.side) return `"${r.id}" is a loose image: it has no before or after`;
    const caps = this.captureRows(round).filter((c) => c.frame === r.id);
    const vp = r.viewport ?? caps[0]?.viewport;
    if (r.viewport && !caps.some((c) => c.viewport === r.viewport)) return `"${r.id}" has no ${r.viewport} viewport in round ${round} (viewports: ${[...new Set(caps.map((c) => c.viewport))].join(", ")})`;
    if (r.side && !caps.some((c) => c.viewport === vp && c.side === r.side)) return `"${r.id}" has no ${r.side} capture at ${vp} in round ${round}`;
    if (r.spot) {
      if (frame.kind === "screen" && !r.side) return `a point or region needs a side: ${r.id}.after@…`;
      const cap = caps.find((c) => c.viewport === vp && c.side === (frame.kind === "image" ? "image" : r.side));
      if (cap && (Math.max(r.spot[0], r.spot[2] ?? 0) > cap.w || Math.max(r.spot[1], r.spot[3] ?? 0) > cap.h)) return `${raw} is outside the ${cap.w}×${cap.h} capture`;
    }
    return null;
  }

  /** What a pinned ref points at in the latest round, following renames. */
  private targetOf(raw: string, aliases?: Map<string, AliasRow>): RefTarget {
    if (raw === "") return { status: "ok", ref: "" };
    const r = parseRef(raw);
    if (!r) return { status: "unknown", ref: null, message: `"${raw}" is not a ref` };
    const n = this.latest();
    if (n && this.idsIn(n).has(r.id)) {
      const problem = this.refProblemIn(n, raw);
      return problem ? { status: "unknown", ref: raw, message: problem } : { status: "ok", ref: raw };
    }
    const a = aliases ? aliases.get(r.id) : this.sql.exec<AliasRow>("SELECT * FROM aliases WHERE old_id = ?", r.id).toArray()[0];
    if (a?.new_id) {
      const now = formatRef({ ...r, id: a.new_id });
      const problem = n ? this.refProblemIn(n, now) : null;
      return problem ? { status: "unknown", ref: now, since: a.round, message: problem } : { status: "renamed", ref: now, since: a.round };
    }
    return a ? { status: "removed", ref: null, since: a.round } : { status: "removed", ref: null };
  }

  /** Resolve refs for the agent: where each points now. */
  async targetsFor(refs: string[]): Promise<Record<string, RefTarget>> {
    this.requireBoard();
    const aliases = this.aliasMap();
    return Object.fromEntries(refs.map((r) => [r, this.targetOf(r, aliases)]));
  }

  private toThread(r: ThreadRow, comments: CommentRow[], target: RefTarget): Thread {
    return {
      id: r.id,
      anchor: { ref: r.ref, round: r.round },
      target,
      status: r.status,
      resolvedBy: r.resolved_by,
      resolvedAt: r.resolved_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      comments: comments.map((c) => ({ id: c.id, authorId: c.author_id, authorName: c.author_name, authorKind: c.author_kind, body: c.body, createdAt: c.created_at })),
    };
  }

  private thread(threadId: string): Thread {
    const r = this.sql.exec<ThreadRow>("SELECT * FROM threads WHERE id = ?", threadId).toArray()[0];
    if (!r) throw new ToolError(`Comment ${threadId} not found on this board.`);
    return this.toThread(r, this.sql.exec<CommentRow>("SELECT * FROM comments WHERE thread_id = ? ORDER BY created_at ASC", threadId).toArray(), this.targetOf(r.ref));
  }

  private threadsAll(status?: ThreadStatus): Thread[] {
    const rows = status
      ? this.sql.exec<ThreadRow>("SELECT * FROM threads WHERE status = ? ORDER BY created_at ASC", status).toArray()
      : this.sql.exec<ThreadRow>("SELECT * FROM threads ORDER BY created_at ASC").toArray();
    if (!rows.length) return [];
    const by = new Map<string, CommentRow[]>();
    for (const c of this.sql.exec<CommentRow>("SELECT * FROM comments ORDER BY created_at ASC").toArray()) {
      if (!by.has(c.thread_id)) by.set(c.thread_id, []);
      by.get(c.thread_id)!.push(c);
    }
    const aliases = this.aliasMap();
    return rows.map((r) => this.toThread(r, by.get(r.id) ?? [], this.targetOf(r.ref, aliases)));
  }

  async listThreads(filter: { status?: ThreadStatus } = {}): Promise<Thread[]> {
    this.requireBoard();
    return this.threadsAll(filter.status);
  }

  async getThread(threadId: string): Promise<Thread> {
    this.requireBoard();
    return this.thread(threadId);
  }

  private async insertComment(threadId: string, body: string, author: Author, now: number) {
    const key = author.kind === "person" && author.secret ? await keyHash(author.secret) : null;
    this.sql.exec(
      "INSERT INTO comments (id, thread_id, author_id, author_name, author_kind, author_key, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      newCommentId(), threadId, author.id, author.name, author.kind, key, body, now,
    );
  }

  private cleanBody(body: string) {
    const b = cleanText(body, LIMITS.commentChars, "Comment");
    if (!b) throw new ToolError("A comment needs some text.");
    return b;
  }

  /** Start a thread pinned to a ref ("" for the whole board) as it was in `round` (default: the latest). */
  async createThread(input: { ref: string; round?: number; body: string; author: Author }): Promise<Thread> {
    this.requireBoard();
    const body = this.cleanBody(input.body);
    const author = cleanAuthor(input.author);
    const round = input.round ?? this.latest();
    const ref = String(input.ref ?? "").trim();
    if (ref !== "") {
      if (!round || !this.roundRow(round)?.finished_at) throw new ToolError(`Round ${round} not found: pin to a finished round, or to the whole board (ref "").`);
      const problem = this.refProblemIn(round, ref);
      if (problem) throw new ToolError(`Can't pin a comment to "${ref}": ${problem}.`);
    }
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM threads").one().n >= LIMITS.threads) throw new ToolError(`This board has reached ${LIMITS.threads} comment threads.`);
    const now = Date.now();
    const id = newThreadId();
    this.sql.exec("INSERT INTO threads (id, ref, round, status, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?)", id, ref, round, now, now);
    await this.insertComment(id, body, author, now);
    this.touch();
    const thread = this.thread(id);
    this.broadcast({ type: "thread", thread });
    await this.notifyRepo();
    return thread;
  }

  /** Reply to a thread. A reply on a resolved thread reopens it. */
  async reply(threadId: string, rawBody: string, rawAuthor: Author): Promise<Thread> {
    this.requireBoard();
    const body = this.cleanBody(rawBody);
    const author = cleanAuthor(rawAuthor);
    const t = this.thread(threadId);
    if (t.comments.length >= LIMITS.repliesPerThread) throw new ToolError(`This thread has reached ${LIMITS.repliesPerThread} replies. Start a new one.`);
    const now = Date.now();
    await this.insertComment(threadId, body, author, now);
    this.sql.exec("UPDATE threads SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?", now, threadId);
    const thread = this.thread(threadId);
    this.broadcast({ type: "thread", thread });
    return thread;
  }

  async setThreadStatus(threadId: string, status: ThreadStatus, byName: string): Promise<Thread> {
    this.requireBoard();
    this.thread(threadId);
    const now = Date.now();
    if (status === "resolved") this.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?", cleanName(byName) || "Someone", now, now, threadId);
    else this.sql.exec("UPDATE threads SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?", now, threadId);
    const thread = this.thread(threadId);
    this.broadcast({ type: "thread", thread });
    await this.notifyRepo();
    return thread;
  }

  async deleteComment(threadId: string, commentId: string, secret?: string): Promise<Thread | null> {
    this.requireBoard();
    this.thread(threadId);
    const c = this.sql.exec<CommentRow>("SELECT * FROM comments WHERE id = ? AND thread_id = ?", commentId, threadId).toArray()[0];
    if (!c) throw new ToolError(`Comment ${commentId} not found in this thread.`);
    if (!c.author_key || !secret || c.author_key !== (await keyHash(secret))) throw new ToolError("That comment was written in another browser. Only its author can delete it.");
    this.sql.exec("DELETE FROM comments WHERE id = ?", commentId);
    if (!this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?", threadId).one().n) {
      this.sql.exec("DELETE FROM threads WHERE id = ?", threadId);
      this.broadcast({ type: "thread-deleted", id: threadId });
      return null;
    }
    this.sql.exec("UPDATE threads SET updated_at = ? WHERE id = ?", Date.now(), threadId);
    const thread = this.thread(threadId);
    this.broadcast({ type: "thread", thread });
    return thread;
  }

  // ---------- notes: one PR-wide doc per board, one per frame ----------

  private emptyNotes(frame: string | null): Notes {
    return { frame, body: "", version: 0, updatedAt: null, updatedBy: null, updatedByKind: null };
  }
  private toNotes(r: NotesRow): Notes {
    return { frame: r.frame || null, body: r.body, version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by, updatedByKind: r.updated_by_kind };
  }
  private notes(frame: string | null): Notes {
    const r = this.sql.exec<NotesRow>("SELECT * FROM notes WHERE frame = ?", frame ?? "").toArray()[0];
    return r ? this.toNotes(r) : this.emptyNotes(frame);
  }
  private allNotes(): Notes[] {
    return this.sql.exec<NotesRow>("SELECT * FROM notes ORDER BY frame").toArray().map((r) => this.toNotes(r));
  }

  async getNotes(frame: string | null): Promise<Notes> {
    this.requireBoard();
    return this.notes(frame);
  }

  async listNotes(): Promise<Notes[]> {
    this.requireBoard();
    return this.allNotes();
  }

  /** Replace the board's (frame null) or a frame's notes. base_version keeps one editor from overwriting another. */
  async writeNotes(input: { frame: string | null; body: string; baseVersion?: number; by: { name: string; kind: AuthorKind } }): Promise<Notes> {
    this.requireBoard();
    if (input.frame !== null) {
      const rounds = [this.latest(), this.openRound()].filter(Boolean) as number[];
      if (!rounds.some((n) => this.frameRows(n).some((f) => f.id === input.frame))) {
        throw new ToolError(`Frame "${input.frame}" not found in the latest${this.openRound() ? " or open" : ""} round. Notes belong to the board (no frame) or to a captured frame.`);
      }
    }
    const body = (input.body ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (body.length > LIMITS.notesChars) throw new ToolError(`Notes too large: ${body.length} characters (limit ${LIMITS.notesChars}).`);
    const cur = this.notes(input.frame);
    if (input.baseVersion !== undefined && input.baseVersion !== cur.version) {
      throw new ToolError(
        `Version conflict: the ${input.frame ? `notes on "${input.frame}"` : "board note"} ${cur.version ? `is at v${cur.version}` : "is empty"}${cur.updatedBy ? ` (last edited by ${cur.updatedBy})` : ""}, you edited v${input.baseVersion}. Read it again and reapply your change.`,
      );
    }
    if (body === cur.body) return cur;
    this.sql.exec(
      `INSERT INTO notes (frame, body, version, updated_at, updated_by, updated_by_kind) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(frame) DO UPDATE SET body = excluded.body, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by, updated_by_kind = excluded.updated_by_kind`,
      input.frame ?? "", body, cur.version + 1, Date.now(), cleanName(input.by.name) || "Someone", input.by.kind === "agent" ? "agent" : "person",
    );
    const notes = this.notes(input.frame);
    this.broadcast({ type: "notes", notes });
    return notes;
  }

  // ---------- the repo's list, retention ----------

  private async notifyRepo() {
    const repoId = this.meta("repo_id");
    if (!repoId || !this.env.REPOS) return;
    try {
      await this.env.REPOS.get(this.env.REPOS.idFromName(repoId)).upsertBoard(await this.summary());
    } catch {}
  }

  /** Retention: delete the images once the last round is RETENTION_MS old. Rows stay, so notes, comments and the record remain. */
  async alarm() {
    if (!this.meta("id")) return;
    const last = this.sql.exec<{ t: number | null }>("SELECT MAX(finished_at) AS t FROM rounds").one().t ?? 0;
    if (this.openRound() && this.claim().live) {
      await this.ctx.storage.setAlarm(Date.now() + LOCK_MS);
      return;
    }
    if (Date.now() < last + RETENTION_MS) {
      await this.ctx.storage.setAlarm(last + RETENTION_MS);
      return;
    }
    const ids = this.sql.exec<{ img: string }>("SELECT DISTINCT img FROM captures").toArray().map((r) => r.img);
    await deleteImages(this.env.MEDIA, ids);
    this.setMeta("purged", "1");
    this.broadcast({ type: "board", reason: "meta" });
  }

  // ---------- live viewer ----------

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {}
  }

  private broadcast(msg: BoardMessage) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {}
    }
  }
}

export { excerpt };
