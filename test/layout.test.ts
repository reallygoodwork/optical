import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createNodeStudio, loadBrand, type NodeStudio } from "../src/node/index.js";

let studio: NodeStudio;
before(async () => {
  studio = createNodeStudio({ brand: await loadBrand("examples/brand/brand.json"), builtinTemplates: false });
});

const long = "The quick brown fox jumps over the lazy dog and keeps running far beyond the edge of its box";

test("layout: boxes, text lines and orphans", async () => {
  const r = await studio.layout({
    size: { width: 800, height: 400 },
    layers: [{ id: "t", type: "text", text: "This sentence wraps neatly onto a second extraordinarily", size: 28, x: 40, y: 40, width: 330, fit: "none" }],
  });
  const t = r.layers.find((l) => l.id === "t")!;
  assert.deepEqual([t.box.x, t.box.y, t.box.width], [40, 40, 330]);
  assert.ok(t.text!.lines.length >= 2, JSON.stringify(t.text!.lines));
  assert.equal(t.text!.lastLineWords, 1, `expected an orphan, got lines ${JSON.stringify(t.text!.lines)}`);
  assert.equal(t.text!.shrunk, false);
});

test("layout: overflow is reported on the region that can't hold its content", async () => {
  const r = await studio.layout({
    size: { width: 800, height: 400 },
    layers: [{ id: "region", type: "group", layout: "column", x: 40, y: 40, width: 300, height: 80,
      children: [{ id: "body", type: "text", text: long, size: 28, fit: "none" }] }],
  });
  const region = r.layers.find((l) => l.id === "region")!;
  assert.ok(region.overflow.bottom > 40, `bottom overflow ${region.overflow.bottom}`);
  assert.equal(r.layers.find((l) => l.id === "body")!.parent, "region");
});

test("layout: shrink-to-fit is visible, and boxes past the canvas are measured", async () => {
  const r = await studio.layout({
    size: { width: 800, height: 400 },
    layers: [
      { id: "fit", type: "text", text: long, size: 60, x: 40, y: 40, width: 300, height: 100 },
      { id: "bleed", type: "shape", x: 700, y: 300, width: 200, height: 200 },
    ],
  });
  const fit = r.layers.find((l) => l.id === "fit")!;
  assert.equal(fit.text!.shrunk, true);
  assert.ok(fit.text!.size < 60);
  assert.deepEqual(r.layers.find((l) => l.id === "bleed")!.offCanvas, { top: 0, right: 100, bottom: 100, left: 0 });
});

test("layout: copy containing $ survives strict tokens", async () => {
  const strict = createNodeStudio({ brand: await loadBrand("examples/brand/brand.json"), builtinTemplates: false, strictTokens: true });
  const r = await strict.layout({ size: "square", layers: [{ id: "p", type: "text", text: "Only $39", width: 400, x: 0, y: 0 }] });
  assert.deepEqual(r.layers[0]!.text!.lines, ["Only $39"]);
});
