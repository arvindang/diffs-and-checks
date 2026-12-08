// End-to-end check through a real MCP client: node scripts/smoke.mjs [baseUrl]
// Plays the agent through three rounds of a PR review (create the board and repo, capture before/after at two
// viewports, a new screen and a loose image, flows between them, finish), plays the person through the REST API
// (comments, notes), then checks what changed between rounds, renames, resolve across rounds, locks, the raw upload
// endpoint and the WebSocket. Asserts the exact tool list.
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.argv[2] || "http://localhost:8789";
const UA = { "User-Agent": "dc-test/smoke" };
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: UA } }));

let passed = 0;
const ok = (cond, msg) => {
  if (!cond) throw new Error(`✗ ${msg}`);
  passed++;
  console.log(`✓ ${msg}`);
};
const raw = async (name, args) => client.callTool({ name, arguments: args });
const call = async (name, args, expectError = false) => {
  const res = await raw(name, args);
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  if (!!res.isError !== expectError) throw new Error(`${name} ${expectError ? "should have failed" : "failed"}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const api = async (path, init = {}) => {
  const res = await fetch(`${base}${path}`, { ...init, headers: { "Content-Type": "application/json", ...(init.headers ?? {}) }, body: init.body && typeof init.body !== "string" && !(init.body instanceof Uint8Array) ? JSON.stringify(init.body) : init.body });
  const body = res.headers.get("Content-Type")?.includes("json") ? await res.json() : await res.arrayBuffer();
  return { status: res.status, body, headers: res.headers };
};

// a solid PNG, w×h, one color (plus an optional differing pixel block), no dependencies
function png(w, h, [r, g, b], dot) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) {
      const hit = dot && x >= dot[0] && x < dot[0] + 8 && y >= dot[1] && y < dot[1] + 8;
      row.set(hit ? [255 - r, 255 - g, 255 - b] : [r, g, b], 1 + x * 3);
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const b64 = (buf) => buf.toString("base64");
const IMG = {
  settingsBefore: png(320, 200, [230, 230, 230]),
  settingsAfter: png(320, 200, [230, 230, 230], [40, 40]),
  settingsMobile: png(120, 240, [220, 230, 240]),
  checkoutAfter: png(320, 200, [250, 240, 230]),
  checkoutFixed: png(320, 200, [250, 240, 230], [100, 60]),
  diagram: png(200, 100, [255, 255, 255], [10, 10]),
  profile: png(320, 200, [200, 220, 200]),
};

// ---------- the contract ----------

const TOOLS = ["add_capture", "comment", "create_board", "finish_round", "get_board", "resolve", "start_round", "write_flows", "write_notes"];
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort().join(",");
ok(names === TOOLS.join(","), `lists ${tools.length} tools: ${names}`);
const instructions = client.getInstructions() || "";
ok(instructions.includes("call resolve") && instructions.includes("Refs:") && instructions.includes("gh pr comment"), "server instructions carry the contract, the ref grammar and how to post");

// ---------- board and repo ----------

const repoName = `smoke-${Date.now().toString(36)}/app`;
const created = await call("create_board", { repo: repoName, number: 42, title: "Settings redesign", branch: "settings-redesign", base: "main" });
const link = created.board_link, repoLink = created.repo_link;
const boardId = link.split("/b/")[1], repoId = repoLink.split("/r/")[1];
ok(/\/b\/[a-z0-9]{14}$/.test(link) && /\/r\/[a-z0-9]{14}$/.test(repoLink) && created.repo_created, `created ${link} and repo page ${repoLink}`);
const dupe = await call("create_board", { repo: repoName, number: 43, title: "x", branch: "x", base: "main" }, true);
ok(/already has a repo page/.test(dupe), "owner/name only creates the repo once");
const again = await call("create_board", { repo: repoLink, number: 42, title: "Settings redesign (v2)", branch: "settings-redesign", base: "main" });
ok(again.board_link === link && again.existing, "create_board on the same PR returns the existing board");
const other = await call("create_board", { repo: repoLink, number: 7, title: "Migrate orders table", branch: "orders-migration", base: "main", nothing_to_see: true });
ok(other.board_link !== link, "a second PR gets its own board");

const vps = await call("write_notes", { link: repoLink, viewports: [{ id: "laptop", size: [1280, 800] }, { id: "mobile", size: [390, 844] }], markdown: "Run `npm run dev`, sign in as demo@example.com.", base_version: 0 });
ok(vps.viewports.length === 2 && vps.recipe_version === 1, "repo recipe and viewport presets saved");

let board = await call("get_board", { link });
ok(board.board.status === "empty" && board.board.latest_round === 0 && !board.pr_comment && board.board.pr.title === "Settings redesign (v2)", "a new board is empty, with the updated title");

// ---------- round 1 ----------

const noRound = await call("add_capture", { link, frame: "settings", side: "after", data: b64(IMG.settingsAfter) }, true);
ok(/No round is open/.test(noRound), "captures need an open round");
const r1 = await call("start_round", { link, task: "First review", planned: ["settings", "checkout", "diagram", "profile"] });
ok(r1.round === 1 && r1.lock && Array.isArray(r1.viewports) && r1.recipe.version === 1, "start_round opens round 1 with a lock, presets and the recipe");
const lock = r1.lock;
const taken = await call("start_round", { link, task: "Another session" }, true);
ok(/being captured by another session/.test(taken), "a second session can't take a claimed board");
const noLock = await call("add_capture", { link, frame: "settings", side: "after", data: b64(IMG.settingsAfter) }, true);
ok(/didn't pass its lock/.test(noLock), "captures need the lock");

const wsMessages = [];
const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/boards/${boardId}/ws`);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
ws.onmessage = (e) => wsMessages.push(JSON.parse(e.data));

const cap = (frame, side, img, extra = {}) => call("add_capture", { link, lock, frame, side, data: b64(img), ...extra });
const c1 = await cap("settings", "before", IMG.settingsBefore, { viewport: "laptop", title: "Settings", state: "signed in as demo" });
ok(c1.round === 1 && /\/i\/[0-9a-f]{24}\.png$/.test(c1.image) && c1.size[0] === 320, "a before capture lands with a public image URL and its size");
ok(!c1.image.includes(boardId), "image URLs don't reveal the board id");
await cap("settings", "after", IMG.settingsAfter, { viewport: "laptop" });
await cap("settings", "after", IMG.settingsMobile, { viewport: "mobile" });
await cap("settings", "before", IMG.settingsMobile, { viewport: "mobile" });
await cap("checkout", "after", IMG.checkoutAfter, { viewport: "laptop", title: "Checkout, empty cart", state: "cart empty" });
const loose = await call("add_capture", { link, lock, frame: "diagram", kind: "image", data: b64(IMG.diagram), title: "Data flow" });
ok(loose.captures_on_frame[0] === "default.image", "a loose image has no side");
const replaced = await cap("checkout", "after", IMG.checkoutAfter, { viewport: "laptop" });
ok(replaced.replaced, "re-sending a capture replaces it");
const badSide = await call("add_capture", { link, lock, frame: "diagram", side: "after", data: b64(IMG.diagram) }, true);
ok(/image|screen/.test(badSide), "a loose image can't take a before/after capture");
const notImg = await call("add_capture", { link, lock, frame: "x", side: "after", data: Buffer.from("<svg></svg>".padEnd(40)).toString("base64") }, true);
ok(/SVG|Not a PNG/.test(notImg), "SVG and non-images are refused");

const fl = await call("write_flows", { link, lock, ops: [{ op: "set", flows: [{ from: "settings", to: "checkout", label: "tap Cart" }, { from: "checkout", to: "diagram" }, { from: "settings", to: "profile", label: "tap Avatar" }] }] });
ok(fl.flows.length === 3 && fl.warnings?.[0]?.includes("profile"), "write_flows sets the paths and warns about a frame not captured yet");
const selfLoop = await call("write_flows", { link, lock, ops: [{ op: "add", from: "settings", to: "settings" }] }, true);
ok(/Invalid edit/.test(selfLoop), "a flow can't loop to itself");
const relabel = await call("write_flows", { link, lock, ops: [{ op: "add", from: "settings", to: "checkout", label: "tap the cart icon" }] });
ok(relabel.flows.length === 3 && relabel.flows[0].includes("cart icon"), "adding an existing flow relabels it");

board = await call("get_board", { link });
ok(board.board.capturing?.round === 1 && board.board.latest_round === 0 && board.frames.length === 0, "the viewer keeps showing the previous round while capturing");

const f1 = await call("finish_round", { link, lock, summary: "First review" });
ok(f1.round === 1 && f1.since_last_round.new.length === 3 && f1.flows === 2, `finish_round publishes round 1 (${f1.since_last_round.new.join(", ")}; ${f1.flows} flows)`);
ok(f1.warnings.some((w) => w.includes("settings → profile")) && f1.warnings.some((w) => w.includes("Planned but not captured: profile")), "flows to uncaptured frames are dropped, with a warning");
ok(f1.pr_comment.includes("<img src=") && f1.pr_comment.includes(link) && f1.pr_comment.includes("**Flows**") && !/pass|fail/i.test(f1.pr_comment), "pr_comment carries thumbnails, flows and the board link, no verdicts");
ok(/gh pr comment 42 --repo/.test(f1.post), "with the gh command to post it");
const lateCap = await cap("settings", "after", IMG.settingsAfter, { viewport: "laptop" }).catch(() => null);
ok(lateCap === null || typeof lateCap === "string", "the lock ends with the round");

// ---------- the person looks (REST) ----------

const view = await api(`/api/boards/${boardId}`);
ok(view.status === 200 && view.body.frames.length === 3 && view.body.flows.length === 2 && view.body.status === "ready", "GET /api/boards returns the round, its flows and status ready");
ok(view.headers.get("x-robots-tag")?.includes("noindex"), "board API responses aren't indexed");
const settingsView = view.body.frames.find((f) => f.id === "settings");
ok(settingsView.viewports.join() === "laptop,mobile" && settingsView.captures.length === 4 && settingsView.diff === "changed", "a frame lists viewports in capture order and says before and after differ");
ok(view.body.frames.find((f) => f.id === "checkout").diff === "new" && view.body.frames.find((f) => f.id === "diagram").diff === "image", "a screen with no before is new; a loose image is an image");
const imgRes = await fetch(`${base}${settingsView.captures[0].src}`);
ok(imgRes.status === 200 && imgRes.headers.get("content-type") === "image/png" && imgRes.headers.get("cache-control").includes("immutable"), "images are served publicly, immutable");
const page = await fetch(`${base}/b/${boardId}`);
ok(page.status === 200 && page.headers.get("content-security-policy")?.includes("script-src 'self'"), "the board page is served with a CSP");
const gone = await api(`/api/boards/${boardId}/verdicts`, { method: "POST", body: {} });
ok(gone.status === 404, "there are no verdicts");

const author = { id: "person-smoke", name: "Arvin", secret: "s".repeat(32) };
const comment = (ref, body) => api(`/api/boards/${boardId}/comments`, { method: "POST", body: { ref, round: 1, body, author } });
const tight = await comment("checkout.after@120x40-300x90", "The empty state is too tight under the header");
ok(tight.status === 201 && tight.body.anchor.ref === "checkout.after@120x40-300x90", "a person pins a comment on a region");
const badPin = await comment("settings.after@9999x10", "off the edge");
ok(badPin.status === 400 && /outside/.test(badPin.body.error), "a pin outside the capture is refused");
const pin = await comment("settings:mobile.after@60x100", "Is this tap target big enough?");
ok(pin.status === 201, "a person pins a comment at a point on a viewport's capture");
await new Promise((r) => setTimeout(r, 200));
ok(wsMessages.some((m) => m.type === "thread"), "viewers hear comments over the WebSocket");
ok(wsMessages.some((m) => m.type === "board" && m.reason === "round-finished"), "viewers hear the round finish");

board = await call("get_board", { link });
ok(board.board.status === "ready" && board.open_comments.length === 2 && board.flows[0] === "settings → checkout (tap the cart icon)", "get_board lists the flows and open comments");
ok(board.pr_comment.includes("Open comments"), "pr_comment lists the open comments");

// ---------- resolve ----------

const res = await raw("resolve", { link: `${link}?r=1#checkout.after@120x40-300x90,settings` });
const rj = JSON.parse(res.content[0].text);
const [reg, whole] = rj.refs;
ok(reg.kind === "region" && reg.region.at.join() === "120,40,300,90" && reg.comments.length === 1 && reg.flows.length === 2, "resolve: a region with its thread and the frame's flows");
ok(whole.kind === "frame" && whole.captures.length === 4 && whole.frame.before_vs_after === "changed", "resolve: a whole frame lists every capture");
ok(res.content.some((c) => c.type === "image" && c.mimeType === "image/png"), "resolve returns the pointed-at capture as an image");
const th = await call("resolve", { link: `${link}?c=${tight.body.id}` });
ok(th.thread.comments[0].text.includes("too tight") && th.frame.id === "checkout", "resolve on a comment link returns the thread and its frame");

// ---------- notes ----------

const n1 = await call("write_notes", { link, markdown: "Redesigns [settings](#settings) and the [empty cart](#checkout.after).", base_version: 0 });
ok(n1.notes_version === 1 && !n1.warnings, "board note written");
const nConflict = await call("write_notes", { link, markdown: "x" }, true);
ok(/already has a note/.test(nConflict), "writing over a note needs base_version");
const pNote = await api(`/api/boards/${boardId}/notes/checkout`, { method: "PUT", body: { body: "Look at the spacing under the header.", baseVersion: 0, by: "Arvin" } });
ok(pNote.status === 200 && pNote.body.version === 1, "a person writes a frame note");
const stale = await api(`/api/boards/${boardId}/notes`, { method: "PUT", body: { body: "y", baseVersion: 0, by: "Arvin" } });
ok(stale.status === 409, "a stale note write is a conflict");

// ---------- round 2: fix, rename, carry over ----------

const r2 = await call("start_round", { link, task: "Fix the empty cart spacing", planned: ["settings", "checkout"] });
ok(r2.round === 2 && r2.last_round.flows_carried.length === 2, "round 2 starts with last round's flows");
const lock2 = r2.lock;
const cap2 = (frame, side, img, extra = {}) => call("add_capture", { link, lock: lock2, frame, side, data: b64(img), ...extra });
await cap2("settings", "before", IMG.settingsBefore, { viewport: "laptop" });
const same = await cap2("settings", "after", IMG.settingsAfter, { viewport: "laptop" });
ok(same.same_as_last_round === true, "add_capture says when bytes match last round");
await cap2("settings", "after", IMG.settingsMobile, { viewport: "mobile" });
await cap2("settings", "before", IMG.settingsMobile, { viewport: "mobile" });
const fixed = await cap2("checkout", "after", IMG.checkoutFixed, { viewport: "laptop" });
ok(fixed.same_as_last_round === false, "a changed capture is flagged");
const ren = await call("write_flows", { link, lock: lock2, ops: [{ op: "rename", id: "settings", to: "account-settings" }] });
ok(ren.renamed.settings === "account-settings" && ren.flows[0].startsWith("account-settings → checkout"), "renaming a frame carries its flows");
const f2 = await call("finish_round", { link, lock: lock2, summary: "Spacing fix" });
ok(f2.since_last_round.same.includes("account-settings") && f2.since_last_round.changed.includes("checkout"), "finish_round says what's the same (renamed too) and what changed");
ok(f2.since_last_round.removed?.includes("diagram") && f2.since_last_round.renamed?.settings === "account-settings" && f2.flows === 1, "removed and renamed frames are reported, and flows to removed frames dropped");

const v2 = await api(`/api/boards/${boardId}`);
const co = v2.body.frames.find((f) => f.id === "checkout");
const acc = v2.body.frames.find((f) => f.id === "account-settings");
ok(co.change === "changed" && acc.change === "same", "the viewer sees what changed since the last round");
ok(v2.body.notes.frames.some((n) => n.frame === "checkout"), "frame notes stay with the frame");
const old = await api(`/api/boards/${boardId}?r=1`);
ok(old.body.round === 1 && old.body.frames.length === 3, "an earlier round stays readable");

const moved = await call("resolve", { link: `${link}?r=1#settings.after@50x50,diagram` });
ok(moved.refs[0].renamed?.now === "account-settings.after@50x50" && moved.refs[0].mapped_to_latest?.exact === true && moved.refs[0].changed_since_seen === false, "an old link follows the rename and maps its point exactly");
ok(moved.refs[1].removed, "a removed frame resolves as removed");
const pinThread = (await api(`/api/boards/${boardId}/comments`)).body.threads.find((t) => t.id === pin.body.id);
ok(pinThread.target.status === "renamed" && pinThread.target.ref === "account-settings:mobile.after@60x100", "comment pins follow the rename");

const d = await call("get_board", { link, from_round: 1 });
ok(d.changes.from === 1 && d.changes.to === 2 && d.changes.frames.changed.includes("checkout") && d.changes.frames.same.includes("account-settings") && d.changes.frames.removed.includes("diagram") && d.changes.flows.removed.length === 1, "get_board from_round: changed, same, removed frames and flows");

// ---------- comments from the agent ----------

const reply = await call("comment", { link: `${link}?c=${tight.body.id}`, text: "Added 16px under the header in round 2.", resolve: true });
ok(reply.status === "resolved" && reply.replies === 1, "the agent replies to and resolves a thread");
const ask = await call("comment", { link: `${link}#checkout.after`, text: "I went with 16px. OK?" });
ok(/\?c=/.test(ask.comment_link) && ask.pinned_to === "checkout.after", "the agent asks the person on a capture");
const boardAsk = await call("comment", { link, ref: "", text: "Round 2 is up." });
ok(boardAsk.pinned_to === "(whole board)", "a comment can pin to the whole board");

// ---------- raw upload, list_boards ----------

const r3 = await call("start_round", { link, task: "Add profile screen" });
const up = await fetch(`${base}/api/boards/${boardId}/captures?lock=${r3.lock}&frame=profile&side=after&viewport=laptop&title=Profile`, { method: "POST", body: IMG.profile });
const upj = await up.json();
ok(up.status === 201 && upj.frame === "profile" && /\/i\/[0-9a-f]{24}\.png$/.test(upj.image), "raw bytes upload to the open round");
const upBad = await fetch(`${base}/api/boards/${boardId}/captures?lock=wrong&frame=profile&side=after`, { method: "POST", body: IMG.profile });
ok(upBad.status === 409 || upBad.status === 403, `raw upload checks the lock (${upBad.status})`);
const renew = await call("start_round", { link, task: "Add profile screen + checkout", lock: r3.lock, planned: ["profile"] });
ok(renew.continued && renew.round === 3, "start_round with the lock renews the claim");
await call("add_capture", { link, lock: r3.lock, frame: "account-settings", side: "before", viewport: "laptop", data: b64(IMG.settingsBefore) });
await call("add_capture", { link, lock: r3.lock, frame: "account-settings", side: "after", viewport: "laptop", data: b64(IMG.settingsAfter) });
await call("add_capture", { link, lock: r3.lock, frame: "account-settings", side: "before", viewport: "mobile", data: b64(IMG.settingsMobile) });
await call("add_capture", { link, lock: r3.lock, frame: "account-settings", side: "after", viewport: "mobile", data: b64(IMG.settingsMobile) });
await call("add_capture", { link, lock: r3.lock, frame: "checkout", side: "after", viewport: "laptop", data: b64(IMG.checkoutFixed) });
await call("write_flows", { link, lock: r3.lock, ops: [{ op: "add", from: "account-settings", to: "profile", label: "tap Avatar" }] });
const f3 = await call("finish_round", { link, lock: r3.lock });
ok(f3.since_last_round.new.includes("profile") && f3.since_last_round.same.includes("account-settings") && f3.flows === 2, "round 3: a new frame and a new flow");

const list = await call("get_board", { link: repoLink });
ok(list.boards.length === 2 && list.boards[0].link === link && list.boards[0].frames === 3 && list.repo.viewports.length === 2, `get_board on a repo link lists boards, most recent first`);
const repoView = await api(`/api/repos/${repoId}`);
ok(repoView.status === 200 && repoView.body.boards.length === 2 && repoView.body.recipe.version === 1 && repoView.body.boards[0].openComments === 3, "GET /api/repos returns boards (with open comments), recipe and viewports");
const nts = await call("get_board", { link: other.board_link });
ok(nts.board.status === "nothing to see" && nts.board.nothing_to_see, "a board with nothing to see says so");
const wrongKind = await call("start_round", { link: repoLink, task: "x" }, true);
ok(/repo link/.test(wrongKind), "board tools refuse a repo link with a hint");

ws.close();
console.log(`\n${passed} checks passed`);
process.exit(0);
