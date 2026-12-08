# AGENTS.md

Guidance for coding agents (Claude Code, Codex) in this repository. CLAUDE.md imports it.

Diffs & Checks is a review board for pull requests that agents fill in over MCP: the agent runs each branch on the person's Mac, captures the screens a PR changes (before on the base branch, after on the PR branch) and the flows between them, and publishes it as a round on one board per PR. The person reviews on a zoomable canvas (frames as cards, flows as arrows; click a frame to zoom into its before/after diff), comments, and points back with links like `/b/<board>?r=2#settings.after@412x230`. Fourth sibling of Divs & Spans (`../divs-and-spans`), Infinite CAD (`../infinite-cad`) and Paths & Points (`../paths-and-points`), on the same bones: one Cloudflare Worker, one Durable Object per board, capability-URL ids, claims, aliases so links survive renames. PLAN.md is the plan (with the Dec 8 rework from verdicts to the canvas). v1: not deployed, no domain.

## Commands

```sh
npm run dev         # wrangler dev on :8789 (builds web/ to public/js first)
npm run smoke       # in a second terminal: end-to-end MCP + REST run against :8789 (pass a base URL to target another host)
npm run typecheck   # tsc for the worker (src/) and the viewer (web/), separate tsconfigs
npm run build:web   # esbuild web/board.ts, web/repo.ts -> public/js (gitignored)
```

No unit tests. Verification is `typecheck` plus `smoke` (scripts/smoke.mjs plays the agent through a real MCP client for three rounds and the person through the REST API, and asserts the exact 9-tool list).

## Decisions (v1)

- **Repo is first-class but thin**: `/r/<repo>` has the board list, the run recipe (markdown) and viewport presets. No golden baseline: `before` is captured fresh from the base branch every round.
- A board starts only when the person asks, one per PR. `create_board` on the same repo + PR returns the existing board.
- **Capability URLs** while single-user: board and repo ids (14 chars) are the only access control. `create_board` with `owner/name` creates the repo page once; after that it needs the repo link (so a name can't be used to find someone's repo).
- **Images are public** at `/i/<image id>.png|jpg`, private repos included, because they go into PR comments. The image id is a hash of the board id and the content hash, so it doesn't reveal the board and a board's images can be deleted alone. Privacy waits for a team tier.
- **Post to the PR with `gh`**, never a bare link: `finish_round` and `get_board` return `pr_comment` (board note, before/after thumbnails with changed screens first, flows, open comments, the link). The server holds no GitHub token.
- Every **frame** (a screen with before/after captures, or a loose image) gets a note and comment threads; each board has one PR-wide note.
- Single reviewer. **No verdicts, checklist or gate** (dropped Dec 8: too much tooling). Status is only empty / capturing / ready / nothing to see.
- Each frame has `diff` (before vs after in the round: new, changed, same, image) and `change` (vs the previous round, by capture-set signature: new, changed, same).
- **Flows** `{from, to, label}` are per round, carried into the next round by `start_round`, and dropped at `finish_round` (with a warning) when either frame wasn't captured.

## Architecture

- **src/schema.ts**: the ref grammar (`frame`, `frame.after`, `frame:vp.before`, `…@XxY`, `…@X1xY1-X2xY2`), `parseRef`/`formatRef`, `REF_DOC`. Pure; the viewer imports it.
- **src/collab.ts**: every shape shared by the Worker, the DOs and the viewer (`BoardView`, `FrameView`, `CaptureView`, `Flow`, `Thread`, `Notes`, `RepoView`, `RoundDiff`, `BoardMessage`) and `LIMITS`. Pure types.
- **src/board.ts**: the `ReviewBoard` Durable Object (SQLite), one per PR: meta, `rounds`, per-round `frames`, `captures` (hash, image id, size; never bytes), `flows`, `aliases` (renames and removals, by round), `threads`/`comments`, `notes` (`""` = the board note). Claims (`start_round` → lock, 10 min, renewed by each capture; an expired open round is discarded by the next `start_round`), `writeFlows`, `finishRound`, `diffRounds`, comments, notes, WebSocket broadcast, the retention alarm (deletes the board's images 30 days after its last round; rows stay). After a change it pushes its `BoardSummary` to the repo's DO.
- **src/repo.ts**: the `RepoFile` Durable Object: name, recipe, viewports, board summaries (most recently updated first). The same class under `name:<owner/name>` only records which repo id a name has.
- **src/mcp.ts**: stateless Streamable HTTP MCP server, 9 tools: `create_board`, `get_board` (a repo link lists boards; `from_round` diffs rounds), `start_round`, `add_capture`, `write_flows`, `finish_round`, `resolve`, `comment`, `write_notes`. `CONTRACT` is the server instructions: structural only, never taste. `prComment()` builds the PR comment. `errorKind()` classifies errors by message text; keep wording consistent (index.ts `errorStatus` too).
- **src/assets.ts**: PNG/JPEG sniffing (type and size from the bytes; SVG and WebP refused), content hash, image id, R2 put/delete, fetch by URL. The Worker never decodes pixels: the visual diff runs in the viewer.
- **src/index.ts**: router. `/mcp`, `/b/<board>` and `/r/<repo>` (viewer pages with a CSP), `/i/<id>.png|jpg` (public images), `/api/boards/<b>` (`?r=`), `/comments[/<thread>[/<comment>]]`, `/notes[/<frame>]`, `/diff?from&to`, `/ws`, `/captures` (raw upload with the lock, for big rounds), `/api/repos/<r>` and `/recipe`.
- **src/analytics.ts**, **src/ids.ts**: as in the siblings. Board ids are hashed; frame ids, refs, notes and images are never recorded.
- **web/**: plain TS, no framework. web/board.ts is the board page shell (bar, panels, keys, theme, history); web/canvas.ts the pan/zoom canvas (cards, flow arrows, auto layout from flows; scroll pans, only pinch zooms); web/detail.ts the per-frame diff view (side by side, onion skin, pixel diff, spots); web/comments.ts and web/notes.ts the Comments and Notes panels; web/repo.ts the repo page. The shell follows Divs & Spans and Infinite CAD: floating grouped bar, Notes panel on the left, Comments or History on the right, phone dock under 820px, light/dark via light-dark() tokens in app.css.

## Not built yet

Deploy (needs the `diffs-and-checks-media` R2 bucket and a domain), accounts and private images (port from divs-and-spans / dangdesign-accounts), a GitHub App to keep the PR comment current, manual card layout on the canvas, video/GIF captures, accessibility facts per capture.

## Conventions

- New viewer features get a keyboard shortcut and a visible `<kbd>` hint.
- Ids are addresses: renames go through `write_flows` op `rename` so aliases are recorded.
- No TS parameter properties or enums in src/.
- Never record boards, ids, notes or images in analytics.
