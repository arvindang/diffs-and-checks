import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index.ts";
import { ID_RE } from "./schema.ts";
import { ToolError } from "./board.ts";
import { type AuthorKind, type BoardStatus, type BoardSummary, type Notes, type RepoView, type Viewport, LIMITS } from "./collab.ts";

type Row = Record<string, SqlStorageValue>;
interface BoardRow extends Row { id: string; number: number; title: string; branch: string; status: BoardStatus; summary: string; latest: number; updated_at: number }

export const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * A repo, thin on purpose: its boards (one per PR, most recently updated first), the run recipe every round follows, and the viewport presets
 * captures use. One object per repo, keyed by its capability id. A second object of the same class, keyed
 * `name:<owner/name>`, only remembers which id a repo name has, so create_board can't make the same repo twice.
 */
export class RepoFile extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  private get ready() {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'").one().n > 0;
  }
  private createSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, number INTEGER NOT NULL, title TEXT NOT NULL, branch TEXT NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, latest INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    `);
  }
  private meta(key: string): string | null {
    if (!this.ready) return null;
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }
  private setMeta(key: string, value: string) {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  private requireRepo() {
    if (!this.meta("id")) throw new ToolError("Repo not found. Check the repo link (…/r/<id>).");
  }

  // ---------- name claims (on the name:<owner/name> object) ----------

  /** Claim a repo name for an id. Returns the id that holds it (the given one if it was free). */
  async claimName(id: string): Promise<string> {
    if (!this.ready) this.createSchema();
    const cur = this.meta("points_to");
    if (cur) return cur;
    this.setMeta("points_to", id);
    return id;
  }

  // ---------- the repo ----------

  async init(id: string, name: string): Promise<void> {
    if (!this.ready) this.createSchema();
    if (this.meta("id")) return;
    this.setMeta("id", id);
    this.setMeta("name", name);
    this.setMeta("created_at", String(Date.now()));
    this.setMeta("viewports", "[]");
  }

  async exists(): Promise<boolean> {
    return !!this.meta("id");
  }

  async repoName(): Promise<string> {
    this.requireRepo();
    return this.meta("name")!;
  }

  private recipe(): Notes {
    const v = Number(this.meta("recipe_version") ?? 0);
    return v
      ? { frame: null, body: this.meta("recipe") ?? "", version: v, updatedAt: Number(this.meta("recipe_at")), updatedBy: this.meta("recipe_by"), updatedByKind: this.meta("recipe_by_kind") as AuthorKind }
      : { frame: null, body: "", version: 0, updatedAt: null, updatedBy: null, updatedByKind: null };
  }

  private boards(): BoardSummary[] {
    return this.sql.exec<BoardRow>("SELECT * FROM boards ORDER BY updated_at DESC").toArray().map((r) => JSON.parse(r.summary) as BoardSummary);
  }

  async getView(): Promise<RepoView> {
    this.requireRepo();
    return {
      id: this.meta("id")!,
      name: this.meta("name")!,
      createdAt: Number(this.meta("created_at")),
      recipe: this.recipe(),
      viewports: JSON.parse(this.meta("viewports") ?? "[]"),
      boards: this.boards(),
    };
  }

  async findBoard(number: number): Promise<string | null> {
    this.requireRepo();
    return this.sql.exec<{ id: string }>("SELECT id FROM boards WHERE number = ?", number).toArray()[0]?.id ?? null;
  }

  async upsertBoard(b: BoardSummary): Promise<void> {
    this.requireRepo();
    this.sql.exec(
      `INSERT INTO boards (id, number, title, branch, status, summary, latest, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET number = excluded.number, title = excluded.title, branch = excluded.branch, status = excluded.status, summary = excluded.summary, latest = excluded.latest, updated_at = excluded.updated_at`,
      b.id, b.number, b.title, b.branch, b.status, JSON.stringify(b), b.latest, b.updatedAt,
    );
  }

  async writeRecipe(input: { body: string; baseVersion?: number; by: { name: string; kind: AuthorKind } }): Promise<Notes> {
    this.requireRepo();
    const body = (input.body ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (body.length > LIMITS.notesChars) throw new ToolError(`Recipe too large: ${body.length} characters (limit ${LIMITS.notesChars}).`);
    const cur = this.recipe();
    if (input.baseVersion !== undefined && input.baseVersion !== cur.version) {
      throw new ToolError(`Version conflict: the recipe ${cur.version ? `is at v${cur.version}` : "is empty"}${cur.updatedBy ? ` (last edited by ${cur.updatedBy})` : ""}, you edited v${input.baseVersion}. Read it again and reapply your change.`);
    }
    if (body === cur.body) return cur;
    this.setMeta("recipe", body);
    this.setMeta("recipe_version", String(cur.version + 1));
    this.setMeta("recipe_at", String(Date.now()));
    this.setMeta("recipe_by", (input.by.name ?? "").trim().slice(0, 40) || "Someone");
    this.setMeta("recipe_by_kind", input.by.kind === "agent" ? "agent" : "person");
    return this.recipe();
  }

  async setViewports(list: Viewport[]): Promise<Viewport[]> {
    this.requireRepo();
    if (list.length > 12) throw new ToolError("At most 12 viewport presets.");
    const seen = new Set<string>();
    for (const v of list) {
      if (!ID_RE.test(v.id ?? "")) throw new ToolError(`Invalid viewport id "${v.id}": use a lowercase slug like mobile, tablet, laptop.`);
      if (seen.has(v.id)) throw new ToolError(`Viewport "${v.id}" is listed twice.`);
      seen.add(v.id);
      if (!Array.isArray(v.size) || v.size.length !== 2 || !v.size.every((n) => Number.isInteger(n) && n > 0 && n <= 10000)) throw new ToolError(`Viewport "${v.id}": size is [width, height] in CSS px.`);
    }
    const clean = list.map((v) => ({ id: v.id, size: [v.size[0], v.size[1]] as [number, number] }));
    this.setMeta("viewports", JSON.stringify(clean));
    return clean;
  }
}
