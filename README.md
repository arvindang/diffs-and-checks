# Diffs & Checks

A review board for pull requests that your agent fills in over MCP. The agent runs each branch on your Mac, captures the screens a PR changes (before on the base branch, after on the PR branch) and the paths between them, and posts it all to one board per PR. The board is a canvas: zoomed out you see every screen and the flows between them; click one to zoom into its diff, base beside branch, with a slider, an overlay and the changed pixels highlighted. You point back at exact spots with links and comments, and the agent fixes what you pointed at in the next round.

```sh
npm install
npm run dev          # http://localhost:8789, MCP at /mcp
npm run smoke        # second terminal
```

Add `http://localhost:8789/mcp` to your agent as a Streamable HTTP MCP server, then ask it for a review board for a PR.

## Links

The address bar is always the link: `/b/<board>?r=<round>#<refs>`.

| Ref | Means |
|---|---|
| `settings` | the whole frame (zoomed into its diff) |
| `settings.after` | the after capture at the frame's first viewport |
| `settings:mobile.before` | the before capture at the `mobile` viewport |
| `settings.after@412x230` | one point, in the capture's own pixels |
| `settings.after@400x200-560x320` | a region |
| `diagram@40x60` | a point on a loose image |

No fragment is the zoomed-out canvas.

## MCP tools

| Tool | What |
|---|---|
| `create_board` | The board for a PR (and the repo page the first time) |
| `get_board` | Board link: frames with captures and what changed, flows, open comments, notes, recipe, the PR comment to post; `from_round` adds what changed between rounds. Repo link: its boards |
| `start_round` | Open the next round and claim the board; returns a lock, the recipe, viewports, last round's frames and flows |
| `add_capture` | One image: a screen's before or after at a viewport, or a loose image |
| `write_flows` | Set, add or remove flows between frames; rename a frame |
| `finish_round` | Publish the round; returns what changed and the PR comment |
| `resolve` | What a link points at: captures, the spot, threads, flows, what changed since |
| `comment` | Reply to, resolve or reopen a thread, or start one on a ref |
| `write_notes` | The board note, a frame's note, or the repo's run recipe and viewports |

The agent posts the PR comment (thumbnails, flows, open comments, the link) with `gh pr comment`; the server holds no GitHub token.

## Viewer keys

`F` fit, `+`/`-` zoom, `J`/`K` next/previous frame, `O` onion skin, `D` diff overlay, `1`–`3` viewport, `C` comment, `N` side panel, `⌘C` copy link, `Esc` back to the canvas.

## Deploy

Not deployed yet. It's the fourth sibling of [Divs & Spans](https://github.com/arvindang/divs-and-spans), Infinite CAD and Paths & Points. Deploying needs the `diffs-and-checks-media` R2 bucket (`wrangler r2 bucket create diffs-and-checks-media`), then `npm run deploy`.

## License

[FSL-1.1-ALv2](LICENSE.md). Use, modify and self-host it for anything except a competing hosted service; each version becomes Apache 2.0 two years after it's released.
