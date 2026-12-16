/** Compare fresh renders using the same native encoder and scene. */
import { createNativeStudio, loadBrand } from "../src/native/index.js";
import type { Scene } from "../src/index.js";

const studio = createNativeStudio({ brand: await loadBrand("examples/brand/brand.json"), memoryCacheMB: 0 });
await studio.warm();
const scenes: Record<string, Scene> = {
  motion: { layers: [
    { type: "image", src: "examples/media/photo.jpg" },
    { type: "text", text: "Optical", textStyle: "display", size: 96, position: "center", width: 420, height: 140,
      keyframes: [{ at: 0, x: -300, rotate: -15 }, { at: 3, x: 300, rotate: 15, ease: "linear" }] },
  ] },
  video: { layers: [
    { type: "image", src: "examples/media/photo.jpg" },
    { type: "video", src: "examples/media/clip.mp4", width: 640, height: 360, position: "center", volume: 0 },
    { type: "text", text: "Optical", size: 96, position: "bottom-left" },
  ] },
  css: { css: ".card{width:320px;height:180px;background:$colors.primary;animation:slide 3s linear both}@keyframes slide{from{translate:0 0}to{translate:900px 480px}}",
    layers: [{ type: "node", html: '<div class="card"></div>' }] },
};
for (const [name, input] of Object.entries(scenes)) {
  const scene = { ...input, size: "1280x720", fps: 30, duration: 3 };
  const times = [[], []] as [number[], number[]];
  for (let i = 0; i < 3; i++) for (const enabled of [false, true]) {
    studio.compositor = enabled;
    const r = await studio.render(scene, { format: "mp4", fresh: true });
    times[Number(enabled)]!.push(Math.round(r.ms));
  }
  console.log(name, "median ms (whole, layers)", times.map(t => t.sort((a, b) => a-b)[1]));
}
