import { buildMotionPlan } from "./motion.js";
import { allLayers, BROWSER_COMPAT_CSS, type PreparedScene } from "./prepare.js";
import type { Keyframe } from "./schema.js";

// Only lift an isolated root rule. Descendant selectors, mixed style sheets and
// competing declarations require the CSS cascade and stay in Takumi.
function pose(body: string, at: number): Keyframe | null {
  const point: Keyframe = { at, ease: "linear" };
  for (const decl of body.split(";").map(s => s.trim()).filter(Boolean)) {
    const parts = decl.split(":").map(s => s.trim());
    if (parts.length !== 2) return null;
    const [prop, value = ""] = parts;
    if (prop === "opacity" && /^(?:0|1|0?\.\d+)$/.test(value) && point.opacity === undefined) {
      point.opacity = Number(value);
      continue;
    }
    const angle = prop === "rotate" ? value : prop === "transform" ? /^rotate\((.*)\)$/.exec(value)?.[1] : null;
    if (angle && /^-?(?:\d+\.?\d*|\.\d+)deg$/.test(angle) && point.rotate === undefined) {
      point.rotate = parseFloat(angle);
      continue;
    }
    const pair = prop === "translate" ? value.split(/\s+/) :
      prop === "transform" ? /^translate\((.*)\)$/.exec(value)?.[1]?.split(/\s*,\s*/) : null;
    if (!pair || point.x !== undefined || pair.length > 2 || !pair.every(v => /^(?:0|-?(?:\d+\.?\d*|\.\d+)px)$/.test(v))) return null;
    point.x = parseFloat(pair[0]!);
    point.y = parseFloat(pair[1] ?? "0");
  }
  return Object.keys(point).length > 2 ? point : null;
}

export function liftCssMotion(ps: PreparedScene): PreparedScene {
  const sheets = ps.css.filter(s => s !== BROWSER_COMPAT_CSS);
  if (sheets.length !== 1) return ps;
  const nodes = allLayers(ps.layers).filter(p => p.layer.type === "node");
  const pl = nodes[0];
  if (!pl || nodes.length !== 1 || !ps.layers.includes(pl) || pl.start || pl.motion) return ps;
  const l = pl.layer;
  if (l.type !== "node" || !l.html || l.background || l.style || l.padding || l.shadow || l.radius || l.blur || l.rotate || l.scale !== undefined || l.opacity !== undefined) return ps;
  const root = pl.htmlNode as { className?: string } | undefined;
  if (!root?.className || /\bstyle\s*=|<style\b/i.test(l.html) || (l.html.match(/\bclass\s*=/gi)?.length ?? 0) !== 1) return ps;
  const match = /^\s*\.([\w-]+)\s*\{([^{}]*)\}\s*@keyframes\s+([\w-]+)\s*\{\s*(?:from|0%)\s*\{([^{}]*)\}\s*(?:to|100%)\s*\{([^{}]*)\}\s*\}\s*$/.exec(sheets[0]!);
  if (!match || match[1] !== root.className) return ps;
  const declarations = match[2]!.split(";").map(s => s.trim()).filter(Boolean);
  const animation = declarations.filter(s => /^animation\s*:/.test(s));
  const rest = declarations.filter(s => !animation.includes(s));
  if (animation.length !== 1 || rest.some(s => !/^(?:background(?:-color)?|color|font-size|font-weight|width|height|display|border-radius|text-align)\s*:[^!{}]+$/.test(s))) return ps;
  const timing = /^animation\s*:\s*([\w-]+)\s+(\d*\.?\d+)(ms|s)\s+linear\s+(?:both|forwards)$/.exec(animation[0]!);
  if (!timing || timing[1] !== match[3]) return ps;
  const duration = Number(timing[2]) / (timing[3] === "ms" ? 1000 : 1);
  const a = pose(match[4]!, 0), b = pose(match[5]!, duration);
  if (!duration || !a || !b || Object.keys(a).sort().join() !== Object.keys(b).sort().join()) return ps;
  if (a.rotate !== undefined && (a.x !== undefined || !rest.some(s => /^width\s*:\s*100%$/.test(s)) || !rest.some(s => /^height\s*:\s*100%$/.test(s)))) return ps;
  const layer = { ...l, keyframes: [a, b] };
  const lifted = { ...pl, layer, motion: buildMotionPlan(layer, ps.brand, Math.min(ps.width, ps.height)) };
  return { ...ps, css: [BROWSER_COMPAT_CSS, `.${root.className}{${rest.join(";")}}`], layers: ps.layers.map(p => p === pl ? lifted : p) };
}
