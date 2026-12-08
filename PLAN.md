# Diffs & Checks: planning doc

_Status: built locally Dec 8 2026 and reworked the same day after Arvin's review (see "Rework" below). Not committed or deployed._

Diffs & Checks is a review board for pull requests that agents fill in over MCP. The agent runs each branch, captures the screens a PR changes (before and after) and the paths between them, and posts it all to one board per PR. The board is a canvas: zoomed out you see every screen of the PR and the flows between them; click one and you zoom into its diff, base next to branch, with a slider, an overlay and the changed pixels highlighted. You point back at exact spots with links and comments.

It is the fourth sibling in the family, on the same bones:

| | Payload the agent writes | What a link points at |
|---|---|---|
| Divs & Spans | HTML/CSS frames | files, frames, elements |
| Infinite CAD | JSON feature tree | parts, features, faces |
| Paths & Points | JSON layer doc | layers, anchors, glyphs |
| **Diffs & Checks** | captures + flows per PR | frames, before/after, a spot or region |

The viewer is for looking, never for authoring. No uploading screenshots by hand. The agent captures; you look and comment.

## Rework (Dec 8, after v1)

Arvin's call after seeing v1: per-screenshot pass/fail and a checklist with verdicts were too much tooling. What he wants is to see images side by side ("this screen goes to this screen", or the diff between current state and the branch), and to treat it a bit like Miro: zoom out to see the screenshots and the paths between them, zoom in to click and see the diff of one screen. So:

- **Dropped**: verdicts (pass/fail/question), the derived status gate, carry-over, the checklist, `write_checklist`, `list_boards` (folded into `get_board` on a repo link) and `diff_rounds` (folded into `get_board` with `from_round`). 11 tools became 9, matching the siblings.
- **Added**: flows (`from → to`, optional label) per round, written with `write_flows`, drawn as arrows on the canvas; per frame, `diff` (before vs after: new, changed, same) next to `change` (vs last round).
- **Kept**: rounds and claims, before captured fresh each round, notes (board + per frame), comment threads pinned to frames, captures, spots and regions, ids and renames, the repo page, the gh PR comment (now thumbnails, flows, open comments and the link).
- "What to try that a screenshot can't show" lives in the board note now.

## Why

With many open PRs, reviewing means checking out each branch, running the app and clicking around. The agent can do the running and the capturing on your Mac. What it can't do is judge whether the change is right. Diffs & Checks splits the work that way: the agent lays out the evidence, you look and comment, and the agent reads your comments back and fixes what you pointed at.

## Core concepts

- **Board**: one per PR (repo, PR number, branch, base, title, PR URL). Its id is a 14-char capability URL like the siblings: `/b/<board>`. Status is only where it is: empty, capturing, ready, nothing to see.
- **Repo**: thin. `/r/<repo>`: its boards (most recently updated first), the run recipe (markdown: how to run the app and what to capture), viewport presets. No golden baseline.
- **Round**: one capture pass. Each fix the agent makes after your comments lands as a new round. Rounds are immutable once finished, like sibling versions; earlier rounds stay readable (`?r=`).
- **Frame**: a screen (`settings`, `checkout-empty`) with a `before` (base branch, captured fresh each round) and an `after` (PR branch), or only `after` for a new screen, at one or more **viewports** (`mobile`, `laptop`) with a **state** note ("signed out, 3 items in cart"). Or a loose image (a diagram, a log): one capture, no side.
- **Flow**: a path between two frames ("settings → checkout, tap Cart"). Flows carry into the next round; ones whose frames aren't captured are dropped.
- **Notes**: one PR-wide note per board (what the PR does, how to reach the screens, what to try that a screenshot can't show) and one per frame.
- **Comments**: threads pinned to a frame, a capture, a spot or region, or the whole board.

## Links: how you point

Same pattern as the siblings: the path names the board, `?r=` is the round you were looking at, the fragment holds comma-separated refs, and the address bar is always the link. No fragment is the zoomed-out canvas; a frame ref zooms into that frame's diff.

```
https://<host>/b/<board>?r=2#settings.after@412x230
```

| Ref | Means |
|---|---|
| `settings` | the whole frame, all viewports, both sides (zoomed into its diff) |
| `settings.after` | the after capture (default viewport) |
| `settings:mobile.before` | the before capture at the `mobile` viewport |
| `settings.after@412x230` | one point, in the capture's own pixels |
| `settings.after@400x200-560x320` | a region, two corners |
| `diagram@40x60` | a point on a loose image |

- Ids are lowercase slugs the agent chooses, stable across rounds, renamed only through `write_flows` op `rename`, which records an alias (old links and pins follow).
- Points use `x` and `-` instead of commas so they don't clash with the ref separator.
- Pixel coordinates are in the round's capture. `resolve` maps a point into the latest round when the capture size is unchanged and says when it can't.

## MCP tools

Stateless Streamable HTTP server, `CONTRACT` as structural instructions, claims, aliases. Nine tools:

| Tool | Does |
|---|---|
| `create_board` | Board for a PR (repo link, or `owner/name` the first time, which creates the repo page), number, branch, base, title, `nothing_to_see?`. Same PR again returns the existing board. |
| `get_board` | Board link: frames with captures and what changed, flows, open comments, notes, recipe, viewports, `pr_comment`; `from_round` adds what changed between rounds. Repo link: its boards, recipe, viewports. |
| `start_round` | Opens the next round and claims the board (10 min, renewed by each capture). Returns a lock, the recipe, viewports, last round's frames and flows. |
| `add_capture` | One image: frame id, `before`/`after` (or a loose image), viewport, title, state, base64 (≤ 8 MB) or a URL. Content-addressed. |
| `write_flows` | Set, add, remove flows; rename a frame. |
| `finish_round` | Publishes the round. Returns what's new, changed, the same, removed or renamed, and `pr_comment`. |
| `resolve` | A link → the frame, captures, the spot or region, note, threads, flows, and whether it changed since the round you saw. Returns the pointed-at capture as an image. |
| `comment` | Reply to, resolve or reopen a thread, or start one on a ref. |
| `write_notes` | Board note, a frame's note, or the repo's recipe and viewports. |

Big rounds can POST raw bytes to `/api/boards/<id>/captures?lock=…` instead of base64.

## Capturing: local, on your Mac

Captures happen on your machine, in whatever session is already working on the branch. The server never runs your app.

1. Check out the base branch, run the app, capture each screen the PR touches (`before`).
2. Check out the PR branch, run it, capture the same screens (`after`), plus any new ones.
3. Write the board note from the diff, including what behaviour changed that a still image can't show.
4. `write_flows` for the paths between screens, `finish_round`, then post `pr_comment` to the PR with `gh` (thumbnails, flows, open comments, the link; never a bare link). The server holds no GitHub token.

How to capture depends on the app: Playwright for web apps (fixed viewports per device), `xcrun simctl io booted screenshot` for iOS Simulator, the screenshot tools in Claude's desktop app for anything else. A small skill (or a `CLAUDE.md` snippet per repo) can hold "how to run this app and which viewports to capture" so every round is consistent.

## Hosting: Cloudflare, like the siblings

- **One Worker** serves `/mcp`, the viewer (`/b/<board>`), the overview, the REST and WebSocket API, and static assets.
- **One SQLite Durable Object per board** (`ReviewBoard`): meta, rounds, frames, captures (hash, size, viewport, state), flows, comment threads, notes, aliases, the claim, WebSocket broadcast. It never touches image bytes. A `RepoFile` DO per repo holds the board list, recipe and viewports.
- **R2** (`MEDIA`, bucket `diffs-and-checks-media`): images at `i/<image id>`, where the id hashes the board id with the bytes' SHA-256, so an unchanged screen across rounds is stored once and a public image URL (`/i/<id>.png`, public in v1 because it goes into PR comments) doesn't reveal the board.
- **Analytics Engine** for tool calls and creates, with board ids hashed and no screen names, check text or images recorded (same rule as the siblings).
- **No image work in the Worker.** Decoding PNGs would blow the free plan's CPU limit. Change detection is by hash on the server; the visual diff (onion skin, side by side, pixel-diff overlay) runs in the viewer, in the browser, like Paths & Points' `web/compare.ts`.

### Cost

- **Storage**: R2's free tier covers 10 GB a month. At about 300 KB per screenshot that's roughly 30,000 captures, and R2 doesn't charge for downloads (egress). Hash dedup stretches it further.
- **Workers and Durable Objects**: at one person's volume this stays inside the free tier, or inside the $5/month Workers Paid plan if that's already on the account for the siblings.
- **To keep it free**: a DO alarm deletes a board's images 30 days after its last round, keeping notes, comments and the record.
- Cloudflare changes its free limits from time to time, so check the [R2 pricing page](https://developers.cloudflare.com/r2/pricing/) before counting on these numbers.

## The viewer

- **Canvas** (`/b/<board>`, zoomed out): an infinite pan/zoom canvas like Miro. Each frame is a card (its after capture, title, a badge for before vs after and for what changed since last round, comment count); flows are arrows between cards, with labels. Laid out automatically, left to right by the flows; frames outside any flow sit in a grid below. Unchanged screens read quieter so the eye goes to what changed. The board note sits beside it.
- **Diff view** (click a card, zoomed in): before and after side by side, a swipe/onion slider, a pixel-diff overlay, viewport tabs, pins at points and regions, the frame's note and threads. Esc zooms back out.
- **Repo page** (`/r/<repo>`): boards, recipe, viewports.
- **Keyboard first**, each with a visible `<kbd>` hint: `F` fit, `+`/`-` zoom, `J`/`K` next/previous frame, `O` onion skin, `D` diff overlay, `1`–`3` viewport, `C` comment, `N` side panel, `⌘C` copy link, `Esc` back to the canvas.
- Live updates over WebSocket while a round is capturing. Phone layout: pinch-zoom canvas, stacked diff view.

## Extras (after v1)

- **PR status on the repo page**: show each PR's GitHub state next to its board.
- **Post to PR without the agent**: a GitHub App that keeps the PR comment current. Needs a token, so it waits for accounts.
- **Video or GIF captures** for checks that are about motion.
- **Accessibility facts** per capture (contrast, tap target sizes) computed locally and attached as notes.
- **Manual layout**: drag cards on the canvas, kept per board.
- **Thumbnails for the zoomed-out canvas** (deferred Dec 8): cards load every capture at full size today, which is fine for small boards. When boards get heavy, serve a small version on the canvas and the full PNG only zoomed in. Two ways: the agent uploads a thumbnail with each capture (`add_capture` takes it alongside the full image; the Worker still never decodes pixels), or Cloudflare Images resizing on `/i/<id>` (paid, no agent change).
- **Accounts and private boards and images** via Dang Design accounts (`~/Projects/dangdesign-accounts`), ported the way Divs & Spans did it: `/w/<slug>/b/<board>`, OAuth on the workspace MCP endpoint, read-only when the plan lapses.

## Repo conventions (match the siblings)

- Name `diffs-and-checks`, TypeScript, no framework in `web/`, esbuild to `public/js`, `wrangler.jsonc` with `nodejs_compat`, `run_worker_first` for `/api/*`, `/mcp`, `/b/*`, `/r/*`, `/i/*`.
- `src/`: `index.ts` (router), `mcp.ts` (tools, `CONTRACT`, `wrap()`, `errorKind()`, the PR comment), `board.ts` (the board DO), `repo.ts` (the repo DO), `schema.ts` (ref grammar), `collab.ts` (shared types), `assets.ts` (R2), `ids.ts`, `analytics.ts`.
- Verification is `npm run typecheck` plus `npm run smoke` (an MCP client plays the agent end to end and asserts the exact tool list). No unit test suite.
- `AGENTS.md` with `CLAUDE.md` importing it. `LICENSE.md` FSL-1.1-ALv2, "Copyright 2026 Arvin Dang", same as the siblings; `"license": "FSL-1.1-ALv2"` in package.json.
- Public repo on GitHub under `arvindang`, like the others.

## Open questions

1. **Domain**: `diffsandchecks.com` (or `.app`, as Infinite CAD did) isn't checked yet.
2. **Board link in the PR comment on public repos**: anyone reading the PR can open the board and comment. Fine for private repos; consider leaving the link out on public ones until accounts exist.
3. **Manual layout**: auto layout from flows may not always read well; dragging cards is the obvious next step.

## Build order

1. ✓ Ref grammar, board DO with rounds, frames, captures, flows; smoke test from day one.
2. ✓ MCP tools with base64 and raw upload to R2.
3. ✓ Viewer: canvas, diff view, link copying, comments, notes; repo page.
4. Deploy (R2 bucket, domain), then the extras.
