// Shapes shared by the Worker, the Durable Objects and the viewer: boards, rounds, frames, flows, comments
// and notes. Pure types and constants (the viewer imports this too), so no Worker or DOM types here.

export type AuthorKind = "person" | "agent";
export type ThreadStatus = "open" | "resolved";
export type Side = "before" | "after" | "image";
export type FrameKind = "screen" | "image";
/** Not a gate: just where the board is. */
export type BoardStatus = "empty" | "capturing" | "ready" | "nothing_to_see";

/** What the viewer sends; the secret is never returned. */
export interface CommentAuthorIn {
  id: string;
  name: string;
  secret: string;
}

export interface CaptureView {
  viewport: string;
  side: Side;
  /** Public image URL path, /i/<id>.png (or .jpg). */
  src: string;
  /** Content hash (first 24 hex of SHA-256 of the bytes): same bytes, same hash. */
  hash: string;
  w: number;
  h: number;
  bytes: number;
}

export interface FrameView {
  id: string;
  kind: FrameKind;
  title: string;
  /** State the capture was taken in, e.g. "signed out, 3 items in cart". */
  state: string;
  /** In capture order; the first is the default (a ref without :viewport means it). */
  viewports: string[];
  captures: CaptureView[];
  /** Versus the previous finished round: new frame, different images, or byte-identical. */
  change: "new" | "changed" | "same";
  /** before vs after within this round, at any viewport: "changed" when the bytes differ, "new" when there's no before. */
  diff: "new" | "changed" | "same" | "image";
}

/** A path between two frames: "this screen goes to this screen". */
export interface Flow {
  from: string;
  to: string;
  /** What gets you there, e.g. "tap Save" (optional). */
  label: string;
}

export interface RoundInfo {
  n: number;
  summary: string;
  by: string;
  startedAt: number;
  finishedAt: number | null;
  /** Commits captured, when the agent passed them. */
  head: string | null;
  base: string | null;
}

export interface Capturing {
  round: number;
  task: string;
  /** Frame ids the agent said are coming. */
  planned: string[];
  /** Frame ids with at least one capture so far. */
  received: string[];
  lockExpiresAt: number;
}

export interface PrInfo {
  /** "owner/name" */
  repo: string;
  number: number;
  title: string;
  url: string;
  branch: string;
  base: string;
}

/** Notes: one PR-wide doc per board (frame null) and one per frame. version 0 = none yet. */
export interface Notes {
  frame: string | null;
  body: string;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  updatedByKind: AuthorKind | null;
}

export interface BoardView {
  id: string;
  pr: PrInfo;
  repo: { id: string; name: string } | null;
  nothingToSee: boolean;
  createdAt: number;
  status: BoardStatus;
  /** Latest finished round (0 = none yet). */
  latest: number;
  /** The round shown (latest unless ?r= asked for an earlier one). */
  round: number;
  rounds: RoundInfo[];
  capturing: Capturing | null;
  /** In capture order. */
  frames: FrameView[];
  flows: Flow[];
  /** Every thread, resolved too. */
  threads: Thread[];
  notes: { board: Notes; frames: Notes[] };
  /** Images older than the retention window were deleted; notes and comments remain. */
  imagesPurged: boolean;
}

export interface Viewport {
  id: string;
  size: [number, number];
}

export interface BoardSummary {
  id: string;
  number: number;
  title: string;
  branch: string;
  status: BoardStatus;
  latest: number;
  frames: number;
  /** Frames whose before and after differ, plus new screens. */
  changed: number;
  openComments: number;
  updatedAt: number;
}

export interface RepoView {
  id: string;
  name: string;
  createdAt: number;
  /** "How to run this app and what to capture": markdown, shared by every board of the repo. */
  recipe: Notes;
  viewports: Viewport[];
  /** Most recently updated first. */
  boards: BoardSummary[];
}

export interface CommentAnchor {
  /** As pinned: frame | frame:vp.side | …@XxY point or …@X1xY1-X2xY2 region | "" for the whole board. */
  ref: string;
  /** Round the commenter was looking at. */
  round: number;
}

export type RefTargetStatus = "ok" | "renamed" | "removed" | "unknown";

export interface RefTarget {
  status: RefTargetStatus;
  ref: string | null;
  since?: number;
  message?: string;
}

export interface ThreadComment {
  id: string;
  authorId: string;
  authorName: string;
  authorKind: AuthorKind;
  body: string;
  createdAt: number;
}

export interface Thread {
  id: string;
  anchor: CommentAnchor;
  target: RefTarget;
  status: ThreadStatus;
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  comments: ThreadComment[];
}

export interface RoundDiff {
  from: number;
  to: number;
  frames: { added: string[]; removed: string[]; changed: string[]; same: string[] };
  flows: { added: Flow[]; removed: Flow[] };
  renamed: Record<string, string>;
}

/** WebSocket messages a board sends its viewers. "board" means refetch. */
export type BoardMessage =
  | { type: "board"; reason: "round-started" | "round-finished" | "meta" }
  | { type: "capturing"; capturing: Capturing | null }
  | { type: "thread"; thread: Thread }
  | { type: "thread-deleted"; id: string }
  | { type: "notes"; notes: Notes };

export const LIMITS = {
  commentChars: 4000,
  notesChars: 20000,
  repliesPerThread: 200,
  threads: 2000,
  framesPerRound: 200,
  flowsPerRound: 400,
  capturesPerRound: 1200,
  flowLabelChars: 80,
  titleChars: 120,
  stateChars: 300,
};
