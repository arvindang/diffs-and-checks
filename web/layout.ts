// Auto-layout for the canvas: frames in the flow graph are layered left→right (longest path from the sources,
// back edges ignored so cycles still lay out), ordered within a layer by capture order; frames in no flow sit
// in a grid below. Pure: sizes in, boxes out (world units).

export interface LayoutNode { id: string; aspect: number }
export interface LayoutEdge { from: string; to: string }
export interface Box { x: number; y: number; w: number; h: number }
export interface Layout {
  boxes: Map<string, Box>;
  /** Canvas order: layer by layer, top to bottom, then the grid row by row. J/K walk this. */
  order: string[];
  /** Edges that point backwards in the layering (cycles); drawn, not used for layout. */
  back: Set<string>;
  bounds: Box;
}

export const CARD_W = 320;
/** Title and badges above the image, in world units. */
export const CARD_HEAD = 52;
const GAP_X = 140, GAP_Y = 56, GRID_GAP = 48, BELOW = 140;
/** Very tall captures (full-page) are cropped to this many card widths. */
const MAX_ASPECT = 2.2;

export const imageHeight = (aspect: number) => Math.round(CARD_W * Math.min(MAX_ASPECT, Math.max(0.2, aspect || 0.625)));
export const edgeKey = (e: LayoutEdge) => `${e.from}>${e.to}`;

export function layout(nodes: LayoutNode[], edges: LayoutEdge[]): Layout {
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const valid = edges.filter((e) => e.from !== e.to && index.has(e.from) && index.has(e.to));
  const out = new Map<string, string[]>();
  for (const e of valid) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e.to);

  // back edges: DFS in capture order; an edge into a node still on the stack closes a cycle
  const back = new Set<string>();
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const to of out.get(id) ?? []) {
      const s = state.get(to);
      if (s === 1) back.add(`${id}>${to}`);
      else if (!s) visit(to);
    }
    state.set(id, 2);
  };
  const inFlow = new Set(valid.flatMap((e) => [e.from, e.to]));
  for (const n of nodes) if (inFlow.has(n.id) && !state.has(n.id)) visit(n.id);

  // longest-path layering over the DAG (Kahn's order)
  const dag = valid.filter((e) => !back.has(edgeKey(e)));
  const indeg = new Map<string, number>();
  for (const id of inFlow) indeg.set(id, 0);
  for (const e of dag) indeg.set(e.to, indeg.get(e.to)! + 1);
  const layer = new Map<string, number>();
  const queue = [...inFlow].filter((id) => !indeg.get(id)).sort((a, b) => index.get(a)! - index.get(b)!);
  for (const id of queue) layer.set(id, 0);
  while (queue.length) {
    const id = queue.shift()!;
    for (const e of dag) {
      if (e.from !== id) continue;
      layer.set(e.to, Math.max(layer.get(e.to) ?? 0, layer.get(id)! + 1));
      indeg.set(e.to, indeg.get(e.to)! - 1);
      if (!indeg.get(e.to)) queue.push(e.to);
    }
  }

  const height = new Map(nodes.map((n) => [n.id, CARD_HEAD + imageHeight(n.aspect)]));
  const boxes = new Map<string, Box>();
  const order: string[] = [];
  const layers: string[][] = [];
  for (const n of nodes) if (layer.has(n.id)) (layers[layer.get(n.id)!] ??= []).push(n.id);
  let flowBottom = 0, flowRight = 0;
  layers.forEach((ids, i) => {
    let y = 0;
    const x = i * (CARD_W + GAP_X);
    for (const id of ids) {
      const h = height.get(id)!;
      boxes.set(id, { x, y, w: CARD_W, h });
      order.push(id);
      y += h + GAP_Y;
    }
    flowBottom = Math.max(flowBottom, y - GAP_Y);
    flowRight = Math.max(flowRight, x + CARD_W);
  });

  const loose = nodes.filter((n) => !layer.has(n.id));
  if (loose.length) {
    const fit = flowRight ? Math.floor((flowRight + GRID_GAP) / (CARD_W + GRID_GAP)) : 0;
    const cols = Math.max(Math.min(fit, loose.length), Math.min(loose.length, Math.max(3, Math.ceil(Math.sqrt(loose.length * 1.6)))));
    let y = boxes.size ? flowBottom + BELOW : 0;
    for (let r = 0; r * cols < loose.length; r++) {
      const row = loose.slice(r * cols, r * cols + cols);
      let rowH = 0;
      row.forEach((n, c) => {
        const h = height.get(n.id)!;
        boxes.set(n.id, { x: c * (CARD_W + GRID_GAP), y, w: CARD_W, h });
        order.push(n.id);
        rowH = Math.max(rowH, h);
      });
      y += rowH + GRID_GAP;
    }
  }

  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const b of boxes.values()) {
    x1 = Math.min(x1, b.x);
    y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  const bounds = boxes.size ? { x: x1, y: y1, w: x2 - x1, h: y2 - y1 } : { x: 0, y: 0, w: CARD_W, h: CARD_W };
  return { boxes, order, back, bounds };
}
