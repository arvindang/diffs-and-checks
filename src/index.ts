import { type Author, ReviewBoard } from "./board.ts";
import { RepoFile } from "./repo.ts";
import { handleMcp } from "./mcp.ts";
import { countryOf, track } from "./analytics.ts";
import { storeImage } from "./assets.ts";
import type { FrameKind, Side } from "./collab.ts";

export { ReviewBoard, RepoFile };

export interface Env {
  BOARDS: DurableObjectNamespace<ReviewBoard>;
  REPOS: DurableObjectNamespace<RepoFile>;
  ASSETS: Fetcher;
  EVENTS?: AnalyticsEngineDataset;
  /** Captures, keyed i/<image id>. */
  MEDIA?: R2Bucket;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** Errors are {error}; the status comes from the message, so keep wording in step with this (and mcp.ts errorKind). */
const errorStatus = (message: string) =>
  /version conflict|being captured by another session/i.test(message) ? 409
  : /written in another browser|didn't pass its lock|isn't the current claim/i.test(message) ? 403
  : /too large/i.test(message) ? 413
  : /isn't configured/i.test(message) ? 501
  : /not found/i.test(message) ? 404
  : 400;

/** Board and repo links are the only access control, so keep them out of search indexes and Referer headers. */
const PRIVATE_HEADERS = { "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

/** The viewer renders data the Worker validated, and images by URL; nothing user-authored runs. */
const VIEWER_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const res = await route(request, env, ctx);
    const path = new URL(request.url).pathname;
    if (res.status === 101 || !/^\/(b|r|api)\//.test(path)) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(PRIVATE_HEADERS)) out.headers.set(k, v);
    return out;
  },
} satisfies ExportedHandler<Env>;

const person = (a: { id?: string; name?: string; secret?: string } | undefined): Author => ({ id: String(a?.id ?? ""), name: String(a?.name ?? ""), secret: a?.secret, kind: "person" });

async function page(env: Env, request: Request, name: string) {
  const p = await env.ASSETS.fetch(new Request(new URL(`/${name}`, request.url), request));
  // Version the bundle URL by its ETag: browsers (Safari especially) otherwise reuse a stale module from memory.
  const js = await env.ASSETS.fetch(new Request(new URL(`/js/${name}.js`, request.url), { method: "HEAD" }));
  const v = (js.headers.get("ETag") ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 12);
  const html = (await p.text()).replaceAll(`/js/${name}.js"`, `/js/${name}.js?v=${v}"`);
  const out = new Response(html, p);
  out.headers.delete("Content-Length");
  out.headers.delete("ETag");
  out.headers.set("Content-Security-Policy", VIEWER_CSP);
  out.headers.set("Cache-Control", "no-cache");
  return out;
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/mcp" || path.startsWith("/mcp/")) return handleMcp(request, env, ctx);

  // viewer pages; the #refs are read client-side
  if (/^\/b\/[a-z0-9]{14}\/?$/.test(path)) return page(env, request, "board");
  if (/^\/r\/[a-z0-9]{14}\/?$/.test(path)) return page(env, request, "repo");

  // images: public in v1 (they go into PR comments), by an id that doesn't reveal the board
  let m = path.match(/^\/i\/([0-9a-f]{24})\.(png|jpg)$/);
  if (m) {
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405);
    const obj = env.MEDIA ? await env.MEDIA.get(`i/${m[1]}`) : null;
    if (!obj) return json({ error: "Image not found (images are deleted 30 days after a board's last round)" }, 404);
    return new Response(obj.body, {
      headers: {
        "Content-Type": obj.httpMetadata?.contentType ?? "image/png",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  const board = (id: string) => env.BOARDS.get(env.BOARDS.idFromName(id));
  const repo = (id: string) => env.REPOS.get(env.REPOS.idFromName(id));

  try {
    m = path.match(/^\/api\/boards\/([a-z0-9]{14})(?:\/(.*))?$/);
    if (m) {
      const [, id, rest = ""] = m;
      const s = board(id);
      if (!(await s.exists())) return json({ error: "not_found" }, 404);

      if (rest === "" && request.method === "GET") {
        const r = url.searchParams.get("r");
        return json(await s.getView(r && /^\d+$/.test(r) ? Number(r) : undefined));
      }

      // comments: people in the viewer. The agent's side is get_board, resolve and the comment tool.
      const c = rest.match(/^comments(?:\/([a-z0-9]+))?(?:\/([a-z0-9]+))?$/);
      if (c) {
        const [, threadId, commentId] = c;
        if (request.method === "GET" && !commentId) return json(threadId ? await s.getThread(threadId) : { threads: await s.listThreads() });
        const body = (await request.json().catch(() => ({}))) as { ref?: string; round?: number; body?: string; status?: string; secret?: string; author?: { id?: string; name?: string; secret?: string } };
        if (request.method === "POST" && !threadId) {
          return json(await s.createThread({ ref: String(body.ref ?? ""), round: Number.isInteger(body.round) ? body.round : undefined, body: String(body.body ?? ""), author: person(body.author) }), 201);
        }
        if (request.method === "POST" && threadId && !commentId) return json(await s.reply(threadId, String(body.body ?? ""), person(body.author)));
        if (request.method === "PATCH" && threadId && !commentId) return json(await s.setThreadStatus(threadId, body.status === "resolved" ? "resolved" : "open", String(body.author?.name ?? "")));
        if (request.method === "DELETE" && threadId && commentId) return json({ thread: await s.deleteComment(threadId, commentId, body.secret) });
        return json({ error: "Method not allowed" }, 405);
      }

      // notes: the board's (PR-wide) and one per frame
      const n = rest.match(/^notes(?:\/([a-z0-9][a-z0-9-]*))?$/);
      if (n) {
        const frame = n[1] ?? null;
        if (request.method === "GET") return json(frame ? await s.getNotes(frame) : { notes: await s.listNotes() });
        if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
        const body = (await request.json().catch(() => ({}))) as { body?: string; baseVersion?: number; by?: string };
        return json(await s.writeNotes({ frame, body: String(body.body ?? ""), baseVersion: Number.isInteger(body.baseVersion) ? body.baseVersion : undefined, by: { name: String(body.by ?? ""), kind: "person" } }));
      }

      if (rest === "diff" && request.method === "GET") {
        const from = Number(url.searchParams.get("from")), to = Number(url.searchParams.get("to"));
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) return json({ error: "Pass from=<round>&to=<round>." }, 400);
        return json(await s.diffRounds(from, to));
      }

      if (rest === "ws") return s.fetch(request);

      // raw upload for big rounds: curl -X POST --data-binary @after.png '<origin>/api/boards/<b>/captures?lock=…&frame=settings&side=after&viewport=laptop'
      if (rest === "captures" && request.method === "POST") {
        const q = url.searchParams;
        const len = Number(request.headers.get("Content-Length") ?? 0);
        if (len > 8 * 1048576) return json({ error: "Image too large (limit 8 MB)" }, 413);
        const kind: FrameKind = q.get("kind") === "image" || q.get("side") === "image" ? "image" : "screen";
        const side = (kind === "image" ? "image" : q.get("side")) as Side;
        if (kind === "screen" && side !== "before" && side !== "after") return json({ error: "Pass side=before or side=after (or kind=image for a loose image)." }, 400);
        await s.checkLock(q.get("lock") ?? undefined);
        const img = await storeImage(env.MEDIA, id, new Uint8Array(await request.arrayBuffer()));
        const out = await s.addCapture({
          lock: q.get("lock") ?? undefined, frame: q.get("frame") ?? "", kind, side, viewport: q.get("viewport") || "default",
          title: q.get("title") ?? undefined, state: q.get("state") ?? undefined, image: img,
        });
        ctx.waitUntil(track(env, { event: "upload", name: "rest", docId: id, country: countryOf(request), size: img.bytes }));
        return json({ round: out.round, frame: out.frame.id, image: `${url.origin}/i/${img.id}.${img.type === "image/jpeg" ? "jpg" : "png"}`, w: img.w, h: img.h, ...(out.sameAsPrevious !== null ? { same_as_previous_round: out.sameAsPrevious } : {}) }, out.replaced ? 200 : 201);
      }

      return json({ error: "Not found" }, 404);
    }

    m = path.match(/^\/api\/repos\/([a-z0-9]{14})(?:\/(recipe))?$/);
    if (m) {
      const r = repo(m[1]);
      if (!(await r.exists())) return json({ error: "not_found" }, 404);
      if (!m[2] && request.method === "GET") return json(await r.getView());
      if (m[2] && request.method === "PUT") {
        const body = (await request.json().catch(() => ({}))) as { body?: string; baseVersion?: number; by?: string };
        return json(await r.writeRecipe({ body: String(body.body ?? ""), baseVersion: Number.isInteger(body.baseVersion) ? body.baseVersion : undefined, by: { name: String(body.by ?? ""), kind: "person" } }));
      }
      return json({ error: "Method not allowed" }, 405);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return json({ error: message }, errorStatus(message));
  }

  return env.ASSETS.fetch(request);
}
