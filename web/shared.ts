// What the board page (web/board.ts) hands its comments and notes modules.
import type { BoardView } from "../src/collab.ts";
import type { Ref } from "../src/schema.ts";

export interface BoardCtx {
  boardId: string;
  view(): BoardView | null;
  selection(): string[];
  /** Select refs: a frame ref zooms into that frame's diff; [] goes back to the canvas. */
  select(refs: string[]): void;
  /** The frame zoomed into, or null on the canvas. */
  openFrame(): string | null;
  /** The element showing a ref's capture right now (zoomed in, current viewport and mode), or null. */
  shotFor(ref: Ref): HTMLElement | null;
  /** A frame's card on the canvas. */
  cardEl(id: string): HTMLElement | null;
  refresh(): Promise<void>;
  link(refs: string[]): string;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
