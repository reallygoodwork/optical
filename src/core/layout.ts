import type { TNode } from "./compile.js";
import { textProps, type PreparedLayer, type PreparedScene } from "./prepare.js";

/** Takumi's measured tree (kept local so core has no runtime dependency on Takumi). */
export interface MeasuredNode {
  width: number;
  height: number;
  /** 2D affine matrix [a, b, c, d, e, f]; e/f are the absolute offset. */
  transform: [number, number, number, number, number, number];
  children: MeasuredNode[];
  runs: { text: string; x: number; y: number; width: number; height: number }[];
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Edges {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LayerLayout {
  id: string;
  type: string;
  /** Id of the enclosing group, if any. */
  parent?: string;
  /** The layer's laid-out box. */
  box: Rect;
  /** What the layer actually draws: its painted box (if any), its children's content and its text lines. Empty (0×0 at the box origin) when nothing is drawn. */
  content: Rect;
  /** How far content spills past the box on each side (px, 0 when it fits). */
  overflow: Edges;
  /** How far the box extends past the canvas on each side (px, 0 when inside). */
  offCanvas: Edges;
  text?: {
    /** One entry per rendered line, in order. */
    lines: string[];
    /** Font size actually used. */
    size: number;
    /** Font size the layer asked for (style or explicit). */
    requestedSize: number;
    /** True when fitting reduced the size below what was asked for. */
    shrunk: boolean;
    /** Words on the final line; 1 on a multi-line text is an orphan. */
    lastLineWords: number;
  };
}

export interface LayoutReport {
  width: number;
  height: number;
  /** Scene time the layout was taken at (seconds). */
  at: number;
  /** Every layer, depth-first in scene order. */
  layers: LayerLayout[];
}

type Tagged = { id: string; role: "box" | "text" };

const r1 = (n: number) => Math.round(n * 10) / 10;
const rect = (m: MeasuredNode): Rect => ({ x: m.transform[4], y: m.transform[5], width: m.width * m.transform[0], height: m.height * m.transform[3] });
const union = (a: Rect, b: Rect): Rect => {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};
const spill = (inner: Rect, outer: Rect): Edges => ({
  top: r1(Math.max(0, outer.y - inner.y)),
  right: r1(Math.max(0, inner.x + inner.width - (outer.x + outer.width))),
  bottom: r1(Math.max(0, inner.y + inner.height - (outer.y + outer.height))),
  left: r1(Math.max(0, outer.x - inner.x)),
});
const round = (r: Rect): Rect => ({ x: r1(r.x), y: r1(r.y), width: r1(r.width), height: r1(r.height) });

/**
 * Pair a compiled frame with Takumi's measurement of it and report, per layer, where it landed,
 * what it draws, and whether anything spills, shrinks or leaves the canvas. Built for agents and
 * evals: overflow, orphans and overlaps become data instead of something to eyeball.
 */
export function buildLayoutReport(ps: PreparedScene, root: TNode, measured: MeasuredNode, tags: Map<TNode, Tagged>, at: number): LayoutReport {
  const boxes = new Map<string, Rect>();
  const texts = new Map<string, { rect: Rect; lines: { text: string; rect: Rect }[] }>();

  const walk = (n: TNode, m: MeasuredNode) => {
    const tag = tags.get(n);
    if (tag?.role === "box") boxes.set(tag.id, rect(m));
    if (tag?.role === "text") {
      const base = rect(m);
      // Lines are reported by their line box (line-height tall), not glyph ink: tight display leading
      // legitimately lets ascenders and descenders poke past the box and that is not overflow.
      const n = m.runs.length || 1;
      const lh = base.height / n;
      texts.set(tag.id, { rect: base, lines: m.runs.map((r, i) => ({ text: r.text, rect: { x: base.x + r.x, y: base.y + i * lh, width: r.width, height: lh } })) });
    }
    const kids = (n as { children?: TNode[] }).children ?? [];
    kids.forEach((k, i) => m.children[i] && walk(k, m.children[i]!));
  };
  walk(root, measured);

  const canvas: Rect = { x: 0, y: 0, width: ps.width, height: ps.height };
  const out: LayerLayout[] = [];

  const visit = (pl: PreparedLayer, parent?: string): Rect | null => {
    const box = boxes.get(pl.id);
    if (!box) return null; // not visible at this time
    const entry: LayerLayout = { id: pl.id, type: pl.layer.type, ...(parent ? { parent } : {}), box: round(box), content: box, overflow: { top: 0, right: 0, bottom: 0, left: 0 }, offCanvas: spill(box, canvas) };
    out.push(entry);
    // A group with no paint of its own draws only its children; everything else draws its box.
    const l = pl.layer as { type: string; background?: string; shadow?: string };
    const paintsBox = l.type !== "group" && l.type !== "text" ? true : !!(l.background || l.shadow);
    let content: Rect | null = paintsBox ? box : null;
    const add = (r: Rect) => (content = content ? union(content, r) : r);
    for (const c of pl.children ?? []) {
      const cc = visit(c, pl.id);
      if (cc) add(cc);
    }
    const t = texts.get(pl.id);
    if (t && pl.layer.type === "text") {
      for (const line of t.lines) add(line.rect);
      const tp = textProps(pl.layer, ps.brand, ps.scene);
      const size = pl.fittedSize ?? tp.size;
      const lines = t.lines.map((l) => l.text);
      const last = (lines[lines.length - 1] ?? "").trim();
      entry.text = { lines, size, requestedSize: tp.size, shrunk: size < tp.size - 0.01, lastLineWords: last ? last.split(/\s+/).length : 0 };
    }
    const drawn = content ?? { x: box.x, y: box.y, width: 0, height: 0 };
    entry.content = round(drawn);
    entry.overflow = spill(drawn, box);
    return content;
  };
  for (const pl of ps.layers) visit(pl);

  return { width: ps.width, height: ps.height, at, layers: out };
}
