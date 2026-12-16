import { createNodeStudio, loadBrand } from "../src/node/index.js";

const studio = createNodeStudio({ brand: await loadBrand("examples/brand/brand.json") });
await studio.warm();
for (const scene of [
  { size: "1920x1080", duration: 8, layers: [{ type: "text" as const, text: "Optical", position: "center" as const, size: 120, start: 4 }] },
  { size: "1920x1080", duration: 8, layers: [{ type: "text" as const, text: "Optical", position: "center" as const, size: 120, enter: "rise" as const, exit: "fade" as const }] },
]) {
  console.log(scene.layers[0]);
  for (const mode of ["reference", "constant", "variable"]) {
    studio.fastPaths = mode !== "reference";
    const times = [];
    for (let i = 0; i < 3; i++) {
      const result = await studio.render(scene, { format: "mp4", fresh: true, variableFrameRate: mode === "variable" });
      times.push(Math.round(result.ms));
    }
    console.log(mode, times, "median ms", [...times].sort((a, b) => a - b)[1], studio.lastStats);
  }
}
