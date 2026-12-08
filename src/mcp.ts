import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Env } from "./index.ts";
import { type ParsedLink, links, newBoardId, newRepoId, parseLink } from "./ids.ts";
import { clientFromUserAgent, countryOf, track } from "./analytics.ts";
import { type Author, type FlowOp, ToolError } from "./board.ts";
import { REPO_NAME_RE } from "./repo.ts";
import { REF_DOC, parseRef } from "./schema.ts";
import { fetchImage, storeImage } from "./assets.ts";
import type { BoardView, CaptureView, Flow, FrameView, Notes, RefTarget, Thread, Viewport } from "./collab.ts";

/** The whole contract is structural. It says how boards, rounds, ids and links work, never what to judge. */
export const CONTRACT = `Diffs & Checks is a review board for pull requests, laid out like a canvas. You run each branch locally, capture the screens a PR changes (before on the base branch, after on the PR branch) and the paths between them, and publish it as one board per PR. The person zooms out to see every screen and the flows between them, zooms in on one to see its before and after side by side with the changed pixels highlighted, and sends you links that point at frames, single captures, or spots and regions on them. You produce the evidence; the person looks and comments.

The contract (structural only):
1. A board is one PR. A repo is thin: its boards, the run recipe (how to run the app and what to capture) and viewport presets. Start a board only when the person asks for one, with create_board.
2. Work in rounds. start_round claims the board and opens round N (10 minutes, renewed by every capture) → add_capture for each image → write_flows → finish_round publishes it. Until then the viewer keeps showing the previous round, so the person never sees half a round. Capture before fresh from the base branch every round, never reuse old images.
3. A frame is a screen (before and after captures, at one or more viewports, plus a state note such as "signed out, 3 items in cart") or a loose image (one capture, no side: a diagram, a log screenshot). A screen that's new in the PR has only after. Flows are the paths between frames ("settings → profile, tap Edit"): they're how the person sees where a screen leads. Flows carry into the next round.
4. Every frame has an id you choose: a lowercase slug that says what it is (settings, checkout-empty). Ids are stable across rounds: capture the same screen under the same id every round, so the board can say what changed and links keep working. Rename only with write_flows op "rename"; old links follow it.
5. A link like <origin>/b/<board>?r=2#settings.after@412x230 points at things. ?r= is the round the person was looking at. ${REF_DOC}
6. When a message has a board link with #refs or ?c=, call resolve on it before changing anything. It says what each ref is: the captures, the point or region, the comment threads on it, and whether it changed since the round the person saw.

Comments: threads pin to a frame, a capture, a spot or region on it, or the whole board. get_board lists the open ones. When you've addressed one (in a new round), reply with what you changed and resolve it with comment; if it needs the person's call, reply and leave it open. comment can also start a thread on a ref to ask the person something.

Notes: one PR-wide note per board (what the PR does, how to reach the changed screens, what to try that a screenshot can't show, test accounts, known gaps) and one note per frame (what changed on it and what to look at). People edit them too: read them with get_board, keep what's there, and write the whole doc back with the base_version you read. Point at things with [text](#<ref>). The repo's run recipe is a note on the repo link.

Posting to the PR: finish_round returns pr_comment, markdown with the board note, before/after thumbnails, the flows and open comments. Post it with gh (the server holds no GitHub token): gh pr comment <number> --repo <owner/name> --body-file <file>, and on later rounds edit that comment (--edit-last) instead of adding another. Never post a bare link.

Workflow: get_board (or create_board) first. Images: add_capture takes base64 PNG or JPEG (8 MB, 25 MP) or an https URL. Re-sending the same bytes costs nothing. For big rounds, POST raw bytes instead: curl --data-binary @after.png '<origin>/api/boards/<board>/captures?lock=<lock>&frame=<id>&side=after&viewport=<id>'.`;

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ToolResult = { content: Content[] };

interface ToolEvent { docId?: string; detail?: string; size?: number; warnings?: number }

/** Errors grouped by cause, so a report can tell conflicts from bad links. Keep error wording in step with this. */
export const errorKind = (message: string) =>
  /didn't pass its lock|no round is open/i.test(message) ? "no_lock"
  : /being captured by another session|version conflict|isn't the current claim/i.test(message) ? "conflict"
  : /couldn't read|no refs in that link|pass a comment link|pin a new comment|a repo link/i.test(message) ? "bad_link"
  : /^invalid/i.test(message) ? "invalid"
  : /too large/i.test(message) ? "too_large"
  : /not found/i.test(message) ? "not_found"
  : "error";

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
const agentName = (client: string) =>
  /claude/.test(client) ? "Claude" : /cursor/.test(client) ? "Cursor" : /codex|openai/.test(client) ? "Codex" : /gemini/.test(client) ? "Gemini" : "Agent";
const excerpt = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const STATUS_WORDS: Record<string, string> = { empty: "empty", capturing: "capturing", ready: "ready", nothing_to_see: "nothing to see" };
const DIFF_WORDS: Record<string, string> = { new: "new screen", changed: "changed", same: "no visual change", image: "image" };

function buildServer(env: Env, request: Request, ctx: ExecutionContext) {
  const origin = new URL(request.url).origin;
  const client = clientFromUserAgent(request.headers.get("User-Agent"));
  const country = countryOf(request);
  const by = `agent:${client}`;
  const L = links(origin);
  const server = new McpServer({ name: "diffs-and-checks", version: "0.1.0" }, { instructions: CONTRACT });

  const boardStub = (id: string) => env.BOARDS.get(env.BOARDS.idFromName(id));
  const repoStub = (id: string) => env.REPOS.get(env.REPOS.idFromName(id));
  const parse = (link: string, want: "board" | "repo" | "any" = "board"): ParsedLink => {
    const p = parseLink(link);
    if (!p) throw new ToolError(`Couldn't read "${link}" as a Diffs & Checks link. Expected ${origin}/b/<board>[?r=<round>][#<ref>,…] or ${origin}/r/<repo>.`);
    if (want !== "any" && p.kind !== want) throw new ToolError(want === "board" ? `That's a repo link; pass a board link (${origin}/b/<board>). get_board on a repo link lists its boards.` : `That's a board link; pass a repo link (${origin}/r/<repo>).`);
    return p;
  };
  const existing = async (p: ParsedLink) => {
    const s = boardStub(p.id);
    if (!(await s.exists())) throw new ToolError("Board not found. Check the link, or create one with create_board.");
    return s;
  };
  const agent: Author = { id: `agent-${client.replace(/[^a-z0-9_-]/g, "").slice(0, 40) || "unknown"}`, name: agentName(client), kind: "agent" };

  const wrap =
    <A,>(tool: string, fn: (args: A, ev: ToolEvent) => Promise<ToolResult>) =>
    async (args: A) => {
      const started = Date.now();
      const link = (args as { link?: unknown }).link;
      const ev: ToolEvent = { docId: typeof link === "string" ? parseLink(link)?.id : undefined };
      const report = (detail: string) => ctx.waitUntil(track(env, { event: "tool", name: tool, actor: client, country, ms: Date.now() - started, ...ev, detail }));
      try {
        const result = await fn(args, ev);
        report(ev.detail ?? "ok");
        return result as ReturnType<typeof text>;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        report(errorKind(message));
        return fail(message);
      }
    };

  // ---------- shapes the agent reads ----------

  const captureOut = (c: CaptureView) => ({ viewport: c.viewport, side: c.side, image: L.image(c.src), size: [c.w, c.h], hash: c.hash });
  const frameOut = (f: FrameView, notes?: Notes) => ({
    id: f.id,
    kind: f.kind,
    title: f.title,
    ...(f.state ? { state: f.state } : {}),
    viewports: f.viewports,
    before_vs_after: DIFF_WORDS[f.diff],
    since_last_round: f.change,
    captures: f.captures.map(captureOut),
    ...(notes?.version ? { notes: { markdown: notes.body, version: notes.version, updated_by: notes.updatedBy } } : {}),
  });
  const flowOut = (f: Flow) => `${f.from} → ${f.to}${f.label ? ` (${f.label})` : ""}`;
  const threadBrief = (boardId: string, t: Thread) => ({
    link: L.comment(boardId, t.id),
    pinned_to: t.anchor.ref || "(whole board)",
    round: t.anchor.round,
    ...(t.target.status === "renamed" ? { now: t.target.ref } : {}),
    ...(t.target.status === "removed" ? { removed: true } : {}),
    ...(t.target.status === "unknown" ? { detached: t.target.message } : {}),
    by: t.comments[0]?.authorName,
    text: excerpt(t.comments[0]?.body ?? ""),
    ...(t.comments.length > 1 ? { replies: t.comments.length - 1, last: `${t.comments.at(-1)!.authorName}: ${excerpt(t.comments.at(-1)!.body, 120)}` } : {}),
  });
  const threadOut = (boardId: string, t: Thread) => ({
    id: t.id,
    link: L.comment(boardId, t.id),
    status: t.status,
    pinned_to: {
      ref: t.anchor.ref || "(whole board)",
      round: t.anchor.round,
      status: t.target.status,
      ...(t.target.ref && t.target.ref !== t.anchor.ref ? { now: t.target.ref } : {}),
      ...(t.target.since !== undefined ? { since_round: t.target.since } : {}),
      ...(t.target.message ? { message: t.target.message } : {}),
    },
    comments: t.comments.map((c) => ({ by: c.authorName, ...(c.authorKind === "agent" ? { agent: true } : {}), at: iso(c.createdAt), text: c.body })),
    ...(t.status === "resolved" ? { resolved_by: t.resolvedBy, resolved_at: iso(t.resolvedAt) } : {}),
  });

  /** The markdown to post on the PR: the board note, before/after thumbnails, the flows and open comments. */
  const prComment = (v: BoardView) => {
    const link = L.board(v.id);
    const changed = v.frames.filter((f) => f.diff === "changed" || f.diff === "new").length;
    const open = v.threads.filter((t) => t.status === "open");
    const lines: string[] = [];
    lines.push(`<!-- diffs-and-checks -->`);
    lines.push(`### Diffs & Checks · round ${v.latest}`);
    lines.push("");
    lines.push(`[Open the board](${link}) · ${v.frames.length} screen${v.frames.length === 1 ? "" : "s"}${v.frames.length ? `, ${changed} changed` : ""}${v.flows.length ? ` · ${v.flows.length} flow${v.flows.length === 1 ? "" : "s"}` : ""}${open.length ? ` · ${open.length} open comment${open.length === 1 ? "" : "s"}` : ""}`);
    if (v.notes.board.body) lines.push("", v.notes.board.body.replace(/\]\(#([^)\s]+)\)/g, (_, r) => `](${L.refs(v.id, [r])})`));
    // changed screens first: that's what the reviewer opens the comment for
    const order = [...v.frames].sort((a, b) => Number(a.diff === "same") - Number(b.diff === "same"));
    if (order.length) {
      lines.push("", "| | Before | After |", "|---|---|---|");
      for (const f of order.slice(0, 15)) {
        const vp = f.viewports[0];
        const at = (side: string) => f.captures.find((x) => x.viewport === vp && x.side === side);
        const img = (x: CaptureView | undefined) => (x ? `<a href="${L.refs(v.id, [f.id])}"><img src="${L.image(x.src)}" width="280" alt="${f.id} ${x.side}"></a>` : "—");
        const label = `**[${f.title.replace(/[|\]]/g, " ")}](${L.refs(v.id, [f.id])})**<br><sub>${DIFF_WORDS[f.diff]}${f.viewports.length > 1 ? ` · ${f.viewports.length} viewports` : ""}</sub>`;
        lines.push(f.kind === "image" ? `| ${label} | | ${img(at("image"))} |` : `| ${label} | ${img(at("before"))} | ${img(at("after"))} |`);
      }
      if (order.length > 15) lines.push(`| …and ${order.length - 15} more on [the board](${link}) | | |`);
    }
    if (v.flows.length) {
      const title = (id: string) => v.frames.find((f) => f.id === id)?.title ?? id;
      lines.push("", "**Flows**", "", ...v.flows.slice(0, 30).map((f) => `- ${title(f.from)} → ${title(f.to)}${f.label ? ` · ${f.label}` : ""}`));
    }
    if (open.length) lines.push("", "**Open comments**", "", ...open.map((t) => `- 💬 [${excerpt(t.comments[0]?.body ?? "", 100).replace(/[\]\n]/g, " ")}](${L.comment(v.id, t.id)}) (${t.comments[0]?.authorName})`));
    if (v.nothingToSee && !v.frames.length) lines.push("", "_Nothing to see: this PR has no visual surface._");
    return lines.join("\n");
  };
  const postHow = (v: BoardView) =>
    `Write pr_comment to a file and post it: gh pr comment ${v.pr.number} --repo ${v.pr.repo} --body-file <file>. If you already posted one for this board, update it instead: add --edit-last.`;

  const repoInfo = async (repoId: string | null) => {
    if (!repoId) return null;
    const r = await repoStub(repoId).getView();
    return { link: L.repo(r.id), name: r.name, viewports: r.viewports, recipe: r.recipe.version ? { markdown: r.recipe.body, version: r.recipe.version } : null };
  };

  // ---------- shared input shapes ----------

  const Link = z.string().describe("A board link, <origin>/b/<board>[?r=<round>][#<refs>]");
  const Lock = z.string().optional().describe("The lock start_round returned");
  const Id = z.string().describe("A lowercase slug that says what it is, stable across rounds");

  server.registerTool(
    "create_board",
    {
      title: "Create board",
      description:
        "Create the review board for a pull request (one board per PR; calling it again for the same repo and PR returns the existing board and updates its title, branches or nothing_to_see). Only when the person asks for a board. repo is the repo link (…/r/<id>) or, the first time, owner/name, which creates the repo page. Returns the board link, the repo link, the run recipe and viewport presets.",
      inputSchema: {
        repo: z.string().describe("Repo link <origin>/r/<id>, or owner/name for a repo that has no page yet"),
        number: z.number().int().min(1).describe("PR number"),
        title: z.string().min(1).max(200).describe("PR title"),
        branch: z.string().min(1).max(200).describe("PR head branch"),
        base: z.string().min(1).max(200).describe("Base branch, e.g. main"),
        url: z.string().optional().describe("PR URL. Default https://github.com/<owner/name>/pull/<number>"),
        nothing_to_see: z.boolean().optional().describe("The PR has no visual surface (database-only, a refactor): the board holds its note and comments only"),
      },
    },
    wrap("create_board", async (a: { repo: string; number: number; title: string; branch: string; base: string; url?: string; nothing_to_see?: boolean }, ev) => {
      let repoId: string;
      let repoName: string;
      let createdRepo = false;
      const asLink = parseLink(a.repo);
      if (asLink?.kind === "repo") {
        const r = repoStub(asLink.id);
        if (!(await r.exists())) throw new ToolError("Repo not found. Check the repo link (…/r/<id>).");
        repoId = asLink.id;
        repoName = await r.repoName();
      } else if (REPO_NAME_RE.test(a.repo.trim())) {
        repoName = a.repo.trim();
        const id = newRepoId();
        const held = await repoStub(`name:${repoName.toLowerCase()}`).claimName(id);
        if (held !== id) {
          throw new ToolError(`${repoName} already has a repo page. Pass its repo link (…/r/<id>) instead of the name: it's in the repo's CLAUDE.md or AGENTS.md if you saved it there, or in get_board on any of its boards. Ask the person for it if you can't find it.`);
        }
        await repoStub(id).init(id, repoName);
        repoId = id;
        createdRepo = true;
      } else throw new ToolError(`Pass repo as a repo link (${origin}/r/<id>) or as owner/name.`);
      const r = repoStub(repoId);
      const found = await r.findBoard(a.number);
      const url = a.url?.trim() || `https://github.com/${repoName}/pull/${a.number}`;
      let boardId: string;
      if (found) {
        boardId = found;
        await boardStub(found).updateMeta({ title: a.title, branch: a.branch, base: a.base, url, ...(a.nothing_to_see !== undefined ? { nothingToSee: a.nothing_to_see } : {}) });
        ev.detail = "existing";
      } else {
        boardId = newBoardId();
        const summary = await boardStub(boardId).init({ id: boardId, repoId, nothingToSee: !!a.nothing_to_see, pr: { repo: repoName, number: a.number, title: a.title, url, branch: a.branch, base: a.base } });
        await r.upsertBoard(summary);
        ev.detail = a.nothing_to_see ? "nothing_to_see" : "new";
        ctx.waitUntil(track(env, { event: "create", name: client, docId: boardId, country }));
      }
      ev.docId = boardId;
      const info = await repoInfo(repoId);
      return text({
        board_link: L.board(boardId),
        ...(found ? { existing: true } : {}),
        repo_link: info!.link,
        ...(createdRepo ? { repo_created: `Save the repo link in the repo's CLAUDE.md or AGENTS.md: later boards need it (create_board with owner/name only works once).` } : {}),
        viewports: info!.viewports.length ? info!.viewports : "none set. Set presets with write_notes on the repo link (viewports), e.g. [{\"id\":\"mobile\",\"size\":[390,844]},{\"id\":\"laptop\",\"size\":[1280,800]}].",
        recipe: info!.recipe ?? "none yet. Once you've worked out how to run this app and what to capture, write it with write_notes on the repo link, so every round is captured the same way.",
        next: "start_round, capture before (base branch) and after (PR branch) for each screen the PR touches, write_flows for the paths between them, finish_round, then post pr_comment to the PR.",
      });
    }),
  );

  server.registerTool(
    "get_board",
    {
      title: "Get board",
      description:
        "Read a board: the PR, the latest round's frames (captures with image URLs, state notes, before vs after, what changed since last round), the flows between them, open comment threads, notes, the repo's recipe and viewports, and pr_comment (the markdown to post to the PR). Pass round to read an earlier one, or from_round to also get what changed between two rounds. With a repo link instead: the repo's boards (most recently updated first), recipe and viewports.",
      inputSchema: {
        link: z.string().describe("A board link <origin>/b/<board>, or a repo link <origin>/r/<repo>"),
        round: z.number().int().min(1).optional().describe("A finished round. Default: the latest (or the link's ?r=)"),
        from_round: z.number().int().min(1).optional().describe("Also return what changed from this round to the one shown: frames added, removed, changed or the same, flows added or removed, renames"),
      },
      annotations: { readOnlyHint: true },
    },
    wrap("get_board", async ({ link, round, from_round }: { link: string; round?: number; from_round?: number }, ev) => {
      const p = parse(link, "any");
      if (p.kind === "repo") {
        const r = repoStub(p.id);
        if (!(await r.exists())) throw new ToolError("Repo not found. Check the repo link (…/r/<id>).");
        const v = await r.getView();
        ev.detail = "repo";
        ev.size = v.boards.length;
        return text({
          repo: { link: L.repo(v.id), name: v.name, viewports: v.viewports, recipe: v.recipe.version ? { markdown: v.recipe.body, version: v.recipe.version } : null },
          boards: v.boards.map((b) => ({ link: L.board(b.id), pr: b.number, title: b.title, branch: b.branch, status: STATUS_WORDS[b.status], round: b.latest, frames: b.frames, changed: b.changed, open_comments: b.openComments, updated: iso(b.updatedAt) })),
        });
      }
      const s = await existing(p);
      const v = await s.getView(round ?? p.round);
      if (from_round !== undefined && from_round >= v.round) throw new ToolError(`from_round must be an earlier round than ${v.round}.`);
      const diff = from_round ? await s.diffRounds(from_round, v.round) : null;
      const open = await s.getOpenRound();
      const noteOf = (id: string) => v.notes.frames.find((n) => n.frame === id);
      ev.size = v.frames.length;
      return text({
        board: {
          link: L.board(v.id),
          pr: v.pr,
          status: STATUS_WORDS[v.status],
          ...(v.nothingToSee ? { nothing_to_see: true } : {}),
          latest_round: v.latest,
          ...(v.round !== v.latest ? { showing_round: v.round } : {}),
          rounds: v.rounds.map((r) => ({ round: r.n, summary: r.summary, finished: iso(r.finishedAt), ...(r.head ? { head: r.head } : {}) })),
          ...(v.capturing ? { capturing: { round: v.capturing.round, task: v.capturing.task, planned: v.capturing.planned, received: v.capturing.received } } : {}),
          ...(open && !v.capturing ? { abandoned_round: `Round ${open.round} was started but its claim expired. start_round discards it and opens a fresh one.` } : {}),
          ...(v.imagesPurged ? { images_purged: "Images were deleted after the retention window; notes and comments remain." } : {}),
        },
        repo: await repoInfo(v.repo?.id ?? null),
        notes: {
          board: v.notes.board.version ? { markdown: v.notes.board.body, version: v.notes.board.version, updated_by: v.notes.board.updatedBy } : { version: 0, note: "No board note yet: write_notes with base_version 0." },
        },
        frames: v.frames.map((f) => frameOut(f, noteOf(f.id))),
        flows: v.flows.map(flowOut),
        open_comments: v.threads.filter((t) => t.status === "open").map((t) => threadBrief(v.id, t)),
        ...(diff ? { changes: diff } : {}),
        ...(v.latest ? { pr_comment: prComment(v), post: postHow(v) } : {}),
        next: !v.latest
          ? "start_round to capture the first round."
          : v.threads.some((t) => t.status === "open")
            ? "resolve the open comment links (and any refs the person sent), fix the branch, then start_round for the next round."
            : "Nothing open on this board.",
      });
    }),
  );

  server.registerTool(
    "start_round",
    {
      title: "Start round",
      description:
        "Open the board's next round and claim it (10 minutes, renewed by every capture; the viewer shows \"capturing round N…\" and the frames you plan). Returns the lock for add_capture, write_flows and finish_round, the repo's recipe and viewport presets, and last round's frames and flows (flows carry into the new round; edit them with write_flows). Pass your lock again to renew or change the plan. An abandoned round (claim expired) is discarded.",
      inputSchema: {
        link: Link,
        task: z.string().min(1).max(200).describe("What this round is, e.g. 'First review' or 'Fix the empty cart spacing'"),
        planned: z.array(z.string()).max(200).optional().describe("Frame ids you're about to capture, shown to the person while you work"),
        head: z.string().max(64).optional().describe("PR head commit captured"),
        base: z.string().max(64).optional().describe("Base commit captured"),
        lock: Lock,
        restart: z.boolean().optional().describe("With your lock: discard what this open round has and start it over"),
      },
    },
    wrap("start_round", async (a: { link: string; task: string; planned?: string[]; head?: string; base?: string; lock?: string; restart?: boolean }, ev) => {
      const p = parse(a.link);
      const s = await existing(p);
      const r = await s.startRound({ task: a.task, planned: a.planned, lock: a.lock, head: a.head, base: a.base, restart: a.restart, by });
      ev.detail = r.continued ? "renew" : r.dropped ? "dropped_abandoned" : "new";
      const v = await s.getView();
      const info = await repoInfo(v.repo?.id ?? null);
      return text({
        lock: r.lock,
        round: r.round,
        expires: iso(r.lockExpiresAt),
        ...(r.dropped ? { note: "An unfinished round was discarded; this one starts empty." } : {}),
        ...(r.continued ? { continued: true } : {}),
        viewports: info?.viewports.length ? info.viewports : "none set: capture at the sizes that matter and name viewports by device (mobile, tablet, laptop). Save presets with write_notes on the repo link.",
        recipe: info?.recipe ?? "none yet: write it on the repo link with write_notes once you know how to run the app.",
        ...(v.latest
          ? {
              last_round: {
                round: v.latest,
                frames: v.frames.map((f) => ({ id: f.id, kind: f.kind, title: f.title, viewports: f.viewports, ...(f.state ? { state: f.state } : {}) })),
                flows_carried: v.flows.map(flowOut),
              },
            }
          : {}),
        next: `For each screen the PR touches: run the base branch and add_capture side before, run the PR branch and add_capture side after, same frame id and viewport${v.latest ? " as last round" : ""}. Then write_flows (the paths between screens) and finish_round.`,
      });
    }),
  );

  server.registerTool(
    "add_capture",
    {
      title: "Add capture",
      description:
        "Add one image to the open round: a screen's before or after capture at a viewport, or a loose image (kind image, no side). Pass the image as base64 PNG or JPEG (a data: URI works; up to 8 MB, 25 MP) or an https URL. The first capture of a frame creates it; title and state describe it. Sending the same frame, side and viewport again replaces that capture. Says whether the image is byte-identical to last round's.",
      inputSchema: {
        link: Link,
        lock: Lock,
        frame: Id.describe("Frame id, e.g. settings or checkout-empty. Same id every round"),
        side: z.enum(["before", "after"]).optional().describe("before = base branch, after = PR branch. Omit for a loose image"),
        kind: z.enum(["screen", "image"]).optional().describe("screen (default) or image: a loose image with no before/after"),
        viewport: z.string().optional().describe("Viewport id, e.g. mobile or laptop (use the repo's presets). Default 'default'"),
        title: z.string().max(120).optional().describe("Human name for the frame, e.g. 'Settings, signed in'"),
        state: z.string().max(300).optional().describe("The state it was captured in, e.g. 'signed out, 3 items in cart'"),
        data: z.string().optional().describe("The image as base64"),
        url: z.string().optional().describe("Or an http(s) URL to fetch it from"),
      },
    },
    wrap("add_capture", async (a: { link: string; lock?: string; frame: string; side?: "before" | "after"; kind?: "screen" | "image"; viewport?: string; title?: string; state?: string; data?: string; url?: string }, ev) => {
      const p = parse(a.link);
      const s = await existing(p);
      if (!a.url === !a.data) throw new ToolError("Pass exactly one of data (base64) or url.");
      const kind = a.kind ?? (a.side ? "screen" : "image");
      if (kind === "screen" && !a.side) throw new ToolError("A screen capture needs side: before (base branch) or after (PR branch). For a loose image pass kind: image.");
      if (kind === "image" && a.side) throw new ToolError("A loose image (kind image) has no side; omit side.");
      await s.checkLock(a.lock);
      let bytes: Uint8Array;
      if (a.url) bytes = await fetchImage(a.url);
      else {
        const b64 = a.data!.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
        if (b64.length > 12 * 1048576) throw new ToolError("Image too large (limit 8 MB).");
        try {
          bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        } catch {
          throw new ToolError("data isn't valid base64.");
        }
      }
      let img;
      try {
        img = await storeImage(env.MEDIA, p.id, bytes);
      } catch (e) {
        throw new ToolError(e instanceof Error ? e.message : String(e));
      }
      ev.size = img.bytes;
      ev.detail = `${a.url ? "url" : "data"}_${kind}`;
      const r = await s.addCapture({ lock: a.lock, frame: a.frame, kind, side: kind === "image" ? "image" : a.side!, viewport: a.viewport || "default", title: a.title, state: a.state, image: img });
      return text({
        round: r.round,
        frame: r.frame.id,
        image: L.image(`/i/${img.id}.${img.type === "image/jpeg" ? "jpg" : "png"}`),
        size: [img.w, img.h],
        ...(r.replaced ? { replaced: true } : {}),
        ...(r.sameAsPrevious !== null ? { same_as_last_round: r.sameAsPrevious } : {}),
        captures_on_frame: r.frame.captures.map((c) => `${c.viewport}.${c.side}`),
      });
    }),
  );

  const FlowIn = z.object({ from: Id, to: Id, label: z.string().max(80).optional().describe("What gets you there, e.g. 'tap Save'") });
  server.registerTool(
    "write_flows",
    {
      title: "Write flows",
      description:
        'Edit the open round\'s flows: the paths between frames ("this screen goes to this screen"), drawn as arrows on the board\'s canvas. Last round\'s flows are already in the round. Ops, applied in order, all or nothing: {"op":"set","flows":[{from,to,label?}]} replaces the list; {"op":"add",from,to,label?} (adds, or relabels an existing one); {"op":"remove",from,to}; {"op":"rename",id,to} renames a frame captured this round (old links and its flows follow). Flows whose frames aren\'t captured by finish_round are dropped.',
      inputSchema: {
        link: Link,
        lock: Lock,
        ops: z.array(
          z.union([
            z.object({ op: z.literal("set"), flows: z.array(FlowIn).max(400) }),
            z.object({ op: z.literal("add"), from: Id, to: Id, label: z.string().max(80).optional() }),
            z.object({ op: z.literal("remove"), from: Id, to: Id }),
            z.object({ op: z.literal("rename"), id: Id, to: Id }),
          ]),
        ).min(1).max(400),
      },
    },
    wrap("write_flows", async (a: { link: string; lock?: string; ops: FlowOp[] }, ev) => {
      const p = parse(a.link);
      const r = await (await existing(p)).writeFlows({ lock: a.lock, ops: a.ops });
      ev.size = r.flows.length;
      ev.warnings = r.warnings.length;
      return text({ round: r.round, flows: r.flows.map(flowOut), ...(Object.keys(r.renamed).length ? { renamed: r.renamed } : {}), ...(r.warnings.length ? { warnings: r.warnings } : {}) });
    }),
  );

  server.registerTool(
    "finish_round",
    {
      title: "Finish round",
      description:
        "Publish the open round: the viewer switches to it and your claim ends. Returns which frames are new, changed or the same as last round, what was removed or renamed, warnings, and pr_comment: markdown to post to the PR with gh.",
      inputSchema: {
        link: Link,
        lock: Lock,
        summary: z.string().max(200).optional().describe("What this round is, e.g. 'Fixed the empty cart spacing'"),
      },
    },
    wrap("finish_round", async (a: { link: string; lock?: string; summary?: string }, ev) => {
      const p = parse(a.link);
      const s = await existing(p);
      const r = await s.finishRound({ lock: a.lock, summary: a.summary });
      const v = await s.getView();
      ev.warnings = r.warnings.length;
      ev.size = r.round;
      return text({
        board_link: L.board(v.id),
        round: r.round,
        since_last_round: { new: r.fresh, changed: r.changed, same: r.same, ...(r.removed.length ? { removed: r.removed } : {}), ...(Object.keys(r.renamed).length ? { renamed: r.renamed } : {}) },
        flows: r.flows,
        warnings: r.warnings.length ? r.warnings : "none",
        ...(v.threads.some((t) => t.status === "open") ? { open_comments: v.threads.filter((t) => t.status === "open").map((t) => threadBrief(v.id, t)), comments_hint: "Reply to and resolve the ones this round addresses." } : {}),
        pr_comment: prComment(v),
        post: postHow(v),
        next: "Post pr_comment to the PR, then tell the person the board is ready (the link).",
      });
    }),
  );

  /** Image content for the agent to look at: the capture bytes, as stored (no decoding in the Worker). */
  const imageContent = async (src: string): Promise<Content | null> => {
    const m = src.match(/^\/i\/([0-9a-f]{24})\.(png|jpg)$/);
    if (!m || !env.MEDIA) return null;
    const obj = await env.MEDIA.get(`i/${m[1]}`);
    if (!obj || obj.size > 3 * 1048576) return null;
    const b = new Uint8Array(await obj.arrayBuffer());
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { type: "image", data: btoa(s), mimeType: m[2] === "jpg" ? "image/jpeg" : "image/png" };
  };

  server.registerTool(
    "resolve",
    {
      title: "Resolve link",
      description:
        "Turn a board link into exactly what the person meant. For each #ref: the frame, the capture(s) with image URLs, the point or region in capture pixels, its note, the comment threads on it, and whether it changed since the round they saw (?r=), with the point mapped into the latest round when the capture size is unchanged. With a comment link (?c=): the thread and what it's pinned to now. Captures a ref points at precisely (a side, point or region) come back as images too (up to 2).",
      inputSchema: { link: z.string().describe("Board link with #refs (and ?r=), or a comment link …?c=<id>") },
      annotations: { readOnlyHint: true },
    },
    wrap("resolve", async ({ link }: { link: string }, ev) => {
      const p = parse(link);
      const s = await existing(p);
      const latestView = await s.getView();
      const images: Content[] = [];
      if (p.commentId) {
        const t = await s.getThread(p.commentId);
        ev.detail = "comment";
        const out: Record<string, unknown> = { board_link: L.board(p.id), thread: threadOut(p.id, t) };
        const pinned = t.target.status === "ok" || t.target.status === "renamed" ? t.target.ref : null;
        if (pinned) {
          const r = parseRef(pinned);
          const f = r && latestView.frames.find((x) => x.id === r.id);
          if (f) out.frame = frameOut(f);
        }
        return text(out);
      }
      if (!p.refs.length) throw new ToolError("No refs in that link: it points at the whole board. Use get_board, or pass a link with #<ref>.");
      ev.size = p.refs.length;
      const seen = p.round && p.round !== latestView.latest ? await s.getView(p.round).catch(() => null) : null;
      const targets = await s.targetsFor(p.refs);
      const results = [];
      for (const raw of p.refs) {
        const ref = parseRef(raw);
        if (!ref) {
          results.push({ ref: raw, error: `"${raw}" is not a ref. ${REF_DOC}` });
          continue;
        }
        const t = targets[raw];
        const out: Record<string, unknown> = { ref: raw };
        if (seen) out.seen_round = seen.round;
        if (t.status === "renamed") out.renamed = { now: t.ref, in_round: t.since };
        if (t.status === "removed") {
          out.removed = t.since ? `Not in the latest round (gone since round ${t.since}).` : "Not on this board.";
        }
        if (t.status === "unknown") out.problem = t.message;
        const nowRef = (t.status === "ok" || t.status === "renamed" || t.status === "unknown") && t.ref ? parseRef(t.ref) : null;
        const thenView = seen ?? latestView;
        const thenFrame = thenView.frames.find((f) => f.id === ref.id);
        const nowFrame = nowRef ? latestView.frames.find((f) => f.id === nowRef.id) : undefined;
        const threadsOn = (id: string) => latestView.threads.filter((th) => [th.target.ref, th.anchor.ref].some((r) => r && parseRef(r)?.id === id)).map((th) => threadBrief(p.id, th));
        if (nowFrame || thenFrame) {
          const f = nowFrame ?? thenFrame!;
          out.kind = ref.spot ? (ref.spot.length === 2 ? "point" : "region") : ref.side || f.kind === "image" ? (f.kind === "image" ? "image" : "capture") : ref.viewport ? "viewport" : "frame";
          out.frame = { id: f.id, kind: f.kind, title: f.title, ...(f.state ? { state: f.state } : {}), viewports: f.viewports, ...(nowFrame ? { before_vs_after: DIFF_WORDS[nowFrame.diff] } : { removed: true }) };
          const fl = latestView.flows.filter((x) => x.from === f.id || x.to === f.id);
          if (fl.length) out.flows = fl.map(flowOut);
          const pick = (fr: FrameView | undefined) => {
            if (!fr) return [];
            const vp = ref.viewport ?? fr.viewports[0];
            const side = fr.kind === "image" ? "image" : ref.side;
            return fr.captures.filter((c) => (ref.viewport || side ? c.viewport === vp : true) && (side ? c.side === side : true));
          };
          const capsNow = pick(nowFrame), capsThen = pick(thenFrame);
          out.captures = (nowFrame ? capsNow : capsThen).map(captureOut);
          if (ref.spot) {
            out[ref.spot.length === 2 ? "point" : "region"] = { at: ref.spot, means: ref.spot.length === 2 ? "[x,y] in the capture's own pixels, from its top-left" : "[x1,y1,x2,y2] in the capture's own pixels" };
            const a = capsThen[0], b = capsNow[0];
            if (seen && a && b) {
              out.mapped_to_latest = a.w === b.w && a.h === b.h
                ? { round: latestView.latest, at: ref.spot, exact: true, image_changed: a.hash !== b.hash }
                : { round: latestView.latest, exact: false, message: `The capture was ${a.w}×${a.h} in round ${seen.round} and is ${b.w}×${b.h} now, so the spot can't be mapped exactly. Scaled estimate:`, at: ref.spot.map((v, i) => Math.round((v * (i % 2 ? b.h / a.h : b.w / a.w)))) };
            }
          }
          if (seen && thenFrame && nowFrame) {
            const sig = (fr: FrameView) => fr.captures.map((c) => `${c.viewport}|${c.side}|${c.hash}`).sort().join(",");
            out.changed_since_seen = sig(thenFrame) !== sig(nowFrame);
          }
          const note = latestView.notes.frames.find((n) => n.frame === f.id);
          if (note?.version) out.notes = { markdown: note.body, version: note.version };
          out.comments = threadsOn(f.id);
          if ((ref.side || ref.spot || f.kind === "image") && images.length < 2) {
            const c = (nowFrame ? capsNow : capsThen)[0];
            const img = c && !latestView.imagesPurged ? await imageContent(c.src) : null;
            if (img) images.push(img);
          }
        }
        results.push(out);
      }
      ev.warnings = results.filter((r) => "error" in r || "problem" in r || "removed" in r).length;
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ board_link: L.board(p.id), latest_round: latestView.latest, refs: results }, null, 2) },
          ...images,
        ],
      };
    }),
  );

  server.registerTool(
    "comment",
    {
      title: "Comment",
      description:
        "Comment threads, live in the viewer. With a comment link (…?c=<id>): text replies (a reply reopens a resolved thread), resolve: true resolves it, false reopens it; pass both to say what you changed and close it. With a board link and a ref (the link's one #ref, or ref; \"\" for the whole board): starts a new thread pinned there, e.g. to ask the person about it.",
      inputSchema: {
        link: z.string().describe("Comment link <origin>/b/<board>?c=<id>, or a board link with the #ref to pin a new thread to"),
        text: z.string().max(4000).optional().describe("Your comment or reply. Plain text"),
        resolve: z.boolean().optional().describe("true resolves the thread, false reopens it"),
        ref: z.string().optional().describe("Ref to pin a new thread to, instead of the link's #ref. \"\" pins it to the whole board"),
      },
    },
    wrap("comment", async ({ link, text: body, resolve, ref }: { link: string; text?: string; resolve?: boolean; ref?: string }, ev) => {
      const p = parse(link);
      const s = await existing(p);
      const reply = !!body?.trim();
      if (!p.commentId) {
        const target = ref ?? (p.refs.length === 1 ? p.refs[0] : undefined);
        if (target === undefined) throw new ToolError("To pin a new comment, pass a board link with one #ref (or pass ref; \"\" is the whole board). To reply to or resolve a thread, pass a comment link (…?c=<id>).");
        if (!reply) throw new ToolError("A new comment needs text.");
        const t = await s.createThread({ ref: target, body: body!, author: agent });
        ev.detail = "create";
        return text({ comment_link: L.comment(p.id, t.id), pinned_to: t.anchor.ref || "(whole board)", round: t.anchor.round, status: t.status, next: "The person sees it in the viewer. Read replies with resolve on the comment link." });
      }
      if (!reply && resolve === undefined) throw new ToolError("Pass text to reply, resolve to resolve or reopen, or both.");
      let thread = reply ? await s.reply(p.commentId, body!, agent) : await s.getThread(p.commentId);
      if (resolve !== undefined) thread = await s.setThreadStatus(p.commentId, resolve ? "resolved" : "open", agent.name);
      ev.detail = reply ? (resolve ? "reply_resolve" : "reply") : resolve ? "resolve" : "reopen";
      return text({ comment_link: L.comment(p.id, thread.id), status: thread.status, replies: thread.comments.length - 1 });
    }),
  );

  server.registerTool(
    "write_notes",
    {
      title: "Write notes",
      description:
        "Replace a markdown notes doc that people and agents both edit. With a board link: the PR-wide board note, or a frame's note with frame (or the link's one #ref). With a repo link: the repo's run recipe (how to run the app, test accounts, which screens and viewports to capture), and viewports sets the presets. Send the whole document, not a diff: read it first (get_board on the board or repo link), keep what people wrote, and pass base_version (0 when there's none yet); the write is rejected if someone saved since. No lock needed. Empty markdown clears it.",
      inputSchema: {
        link: z.string().describe("Board link (board or frame note) or repo link (recipe)"),
        frame: z.string().optional().describe("Frame whose note this is. Omit for the board note"),
        markdown: z.string().max(20000).optional().describe("The full doc. Point at frames, captures and spots with [text](#<ref>)"),
        base_version: z.number().int().min(0).optional().describe("The version you read. Required once the doc exists"),
        viewports: z.array(z.object({ id: Id, size: z.tuple([z.number().int(), z.number().int()]) })).max(12).optional().describe("Repo link only: viewport presets, e.g. [{\"id\":\"mobile\",\"size\":[390,844]}]"),
      },
    },
    wrap("write_notes", async (a: { link: string; frame?: string; markdown?: string; base_version?: number; viewports?: Viewport[] }, ev) => {
      const p = parse(a.link, "any");
      const name = { name: agent.name, kind: "agent" as const };
      if (p.kind === "repo") {
        const r = repoStub(p.id);
        if (!(await r.exists())) throw new ToolError("Repo not found. Check the repo link (…/r/<id>).");
        if (a.frame) throw new ToolError("A repo link takes the recipe (markdown) and viewports; frames belong to boards.");
        const out: Record<string, unknown> = { repo_link: L.repo(p.id) };
        if (a.viewports) out.viewports = await r.setViewports(a.viewports);
        if (a.markdown !== undefined) {
          const cur = (await r.getView()).recipe;
          if (a.base_version === undefined && cur.version) throw new ToolError(`The recipe already exists (v${cur.version}, last edited by ${cur.updatedBy}). Read it with get_board on the repo link, keep what's there, and call again with base_version: ${cur.version}.`);
          const n = await r.writeRecipe({ body: a.markdown, baseVersion: a.base_version, by: name });
          out.recipe_version = n.version;
          ev.size = a.markdown.length;
        }
        if (!a.viewports && a.markdown === undefined) throw new ToolError("Pass markdown (the recipe), viewports, or both.");
        ev.detail = "repo";
        return text(out);
      }
      if (a.viewports) throw new ToolError("viewports belong to the repo: pass the repo link.");
      if (a.markdown === undefined) throw new ToolError("Pass markdown: the whole note.");
      const s = await existing(p);
      const frame = a.frame ?? (p.refs.length === 1 ? parseRef(p.refs[0])?.id : undefined) ?? null;
      if (a.base_version === undefined) {
        const cur = await s.getNotes(frame);
        if (cur.version) throw new ToolError(`${frame ? `Frame "${frame}"` : "The board"} already has a note (v${cur.version}, last edited by ${cur.updatedBy}). Read it with get_board, keep what's there, and call again with base_version: ${cur.version}.`);
      }
      const n = await s.writeNotes({ frame, body: a.markdown, baseVersion: a.base_version, by: name });
      ev.size = a.markdown.length;
      ev.detail = frame ? "frame" : "board";
      // refs in the note that don't point at anything in the latest round
      const refs = [...new Set([...a.markdown.matchAll(/\]\(#([^)\s]+)\)/g)].flatMap((m) => m[1].split(",")))];
      const t: Record<string, RefTarget> = refs.length ? await s.targetsFor(refs) : {};
      const stale = Object.entries(t).filter(([, x]) => x.status !== "ok").map(([r, x]) => `#${r}: ${x.status === "renamed" ? `renamed to ${x.ref}` : x.message ?? x.status}`);
      return text({ board_link: L.board(p.id), ...(frame ? { frame } : { note: "board" }), notes_version: n.version, ...(stale.length ? { warnings: stale } : {}) });
    }),
  );

  return server;
}

/** Stateless Streamable HTTP: a fresh server + transport per request. State lives in the Durable Objects. */
export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  ctx.waitUntil(
    request
      .clone()
      .json()
      .then((body: any) => {
        const init = (Array.isArray(body) ? body : [body]).find((m) => m?.method === "initialize");
        if (!init) return;
        const info = init.params?.clientInfo ?? {};
        return track(env, { event: "connect", name: String(info.name ?? "unknown").slice(0, 64), actor: clientFromUserAgent(request.headers.get("User-Agent")), detail: String(info.version ?? "").slice(0, 32), country: countryOf(request) });
      })
      .catch(() => {}),
  );
  const server = buildServer(env, request, ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
