/** Renders the landing page's share card with Optical itself: npm run site:og */
import { writeFile } from "node:fs/promises";
import { createNodeStudio, loadBrand } from "../../src/node/index.js";

const studio = createNodeStudio({ brand: await loadBrand("scripts/site/brand.json") });
const plate = (id: string, src: string, x: number, y: number, w: number, h: number, label: string) => [
  { id: `${id}-plate`, type: "shape" as const, fill: "$colors.surface", stroke: "$colors.rule", strokeWidth: 1, x, y, width: w, height: h + 32 },
  { id: `${id}-chip`, type: "text" as const, text: label, textStyle: "label", size: 11, color: "$colors.muted", x: x + 10, y: y + 8 },
  { id, type: "image" as const, src, fit: "cover" as const, x: x + 6, y: y + 26, width: w - 12, height: h },
];

const out = await studio.render({
  size: "og",
  background: "$colors.page",
  layers: [
    // Swiss document rules (black top masthead rule + light bottom rule)
    { id: "rule-top", type: "shape", fill: "$colors.ink", x: 56, y: 100, width: 540, height: 2 },
    { id: "rule-bot", type: "shape", fill: "$colors.rule", x: 56, y: 472, width: 540, height: 1 },
    // Monochrome aperture mark + metadata
    { id: "mark-ring", type: "shape", shape: "circle", fill: "transparent", stroke: "$colors.ink", strokeWidth: 3, x: 56, y: 60, width: 22, height: 22 },
    { id: "mark-dot", type: "shape", shape: "circle", fill: "$colors.ink", x: 64, y: 68, width: 6, height: 6 },
    { id: "eyebrow", type: "text", text: "@REALLYGOODWORK/OPTICAL · MIT", textStyle: "label", size: 13, color: "$colors.muted", x: 90, y: 63, width: 480 },
    // Typography
    { id: "name", type: "text", text: "Optical", textStyle: "display", size: 108, x: 52, y: 128, width: 540 },
    { id: "line", type: "text", text: "One JSON scene. Every brand asset out.", textStyle: "statement", size: 30, color: "$colors.dim", x: 56, y: 262, width: 520 },
    // Footer specs
    { id: "formats", type: "text", text: "PNG · JPEG · WebP · GIF · MP4 · WebM · SVG · PDF", textStyle: "label", size: 13, color: "$colors.ink", x: 56, y: 494, width: 540 },
    { id: "studio", type: "text", text: "Really Good Work Inc.  ·  optical.reallygood.work", textStyle: "label", size: 12, color: "$colors.muted", x: 56, y: 534, width: 540 },
    // Specimen plates
    ...plate("reel", "$assets.reel", 648, 56, 206, 486, "01 · Reel 9:16"),
    ...plate("square", "$assets.square", 866, 56, 278, 272, "02 · Square 1:1"),
    ...plate("landscape", "$assets.landscape", 866, 374, 278, 168, "03 · Landscape 16:9"),
  ],
}, { format: "png" });

await writeFile("site/media/og.png", out.data);
console.log(`site/media/og.png ${out.width}x${out.height} ${Math.round(out.ms)} ms`);
