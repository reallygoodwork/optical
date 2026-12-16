import { createBrowserStudio, type RenderResult } from "../../src/browser/index.js";
import { canvas2d, webgl, webgpu } from "./sources.js";

type Check = { name: string; ok: boolean; optional?: boolean; ms?: number; detail?: string; data?: string; ext?: string };
const checks: Check[] = [];
const b64 = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };

async function check(name: string, f: () => Promise<RenderResult | string | void>, o: { optional?: boolean; keep?: boolean } = {}) {
  const t = performance.now();
  try {
    const r = await f();
    const c: Check = { name, ok: true, optional: o.optional, ms: Math.round(performance.now() - t) };
    if (r && typeof r === "object") {
      c.detail = `${r.width}x${r.height} ${r.frames}f ${(r.data.byteLength / 1024).toFixed(0)}KB ${r.engine}`;
      if (o.keep !== false) { c.data = b64(r.data); c.ext = r.ext; }
    } else if (typeof r === "string") c.detail = r;
    checks.push(c);
  } catch (e) {
    checks.push({ name, ok: false, optional: o.optional, detail: String((e as Error)?.message ?? e).slice(0, 300) });
  }
}

const brand = await (await fetch("/examples/brand/brand.json")).json();
for (const f of brand.fontFaces) f.src = "/examples/brand/" + f.src.replace("./", "");
for (const k of Object.keys(brand.assets)) brand.assets[k] = "/examples/brand/" + brand.assets[k].replace("./", "");
const studio = createBrowserStudio({ brand, backend: { compositor: true, wasm: "/node_modules/@takumi-rs/wasm/pkg/takumi_wasm_bg.wasm", pdfWasm: "/node_modules/takumi-pdf/pkg/takumi_pdf_wasm_bg.wasm" } });
studio.registerSource("canvas2d", canvas2d).registerSource("webgl", webgl("webgl")).registerSource("webgl2", webgl("webgl2")).registerSource("webgpu", webgpu());

// Platform capabilities
await check("WebAssembly", async () => { await studio.warm(); return "Takumi wasm loaded"; });
for (const [codec, cfg] of [["H.264", "avc1.42001f"], ["VP9", "vp09.00.10.08"], ["AV1", "av01.0.04M.08"]] as const) {
  await check(`WebCodecs encode ${codec}`, async () => {
    const s = await VideoEncoder.isConfigSupported({ codec: cfg, width: 640, height: 360 });
    if (!s.supported) throw new Error("unsupported");
    return "supported";
  }, { optional: codec !== "VP9" });
}

if (location.hash === "#motion") {
  for (const [name, input] of [
    ["motion", { size: "1280x720", duration: 3, layers: [
      { type: "image", src: "/examples/media/photo.jpg" },
      { type: "text", text: "Optical", textStyle: "display", size: 96, position: "center", width: 420, height: 140,
        keyframes: [{ at: 0, x: -300, rotate: -15 }, { at: 3, x: 300, rotate: 15, ease: "linear" }] },
    ] }],
    ["video", { template: "announcement", props: { headline: "WebCodecs", media: "/examples/media/clip.mp4" } }],
  ] as const) {
    for (let i = 0; i < 3; i++) for (const enabled of [false, true]) {
      studio.compositor = enabled;
      await check(`${name} compositor=${enabled}`, () =>
        studio.render(input as any, { format: "mp4", fresh: true, scale: name === "video" ? 0.5 : 1 }), { keep: false });
    }
  }
}

if (location.hash === "#holds") {
  const scene = { size: "1920x1080", duration: 8, fps: 30, layers: [
    { type: "text" as const, text: "Optical", position: "center" as const, size: 120, start: 4 },
  ] };
  for (let i = 0; i < 3; i++) {
    for (const variableFrameRate of [false, true]) {
      await check(`1080p holds (variableFrameRate=${variableFrameRate})`, () =>
        studio.render(scene, { format: "mp4", fresh: true, variableFrameRate }), { keep: false });
    }
  }
}

// Renders
const quote = { template: "quote-card", props: { quote: "Rendered on your device.", author: "Scout" } };
await check("PNG (WASM)", () => studio.render(quote));
await check("JPEG + WebP", async () => { await studio.render(quote, { format: "webp" }); return studio.render(quote, { format: "jpeg" }); });
await check("SVG", () => studio.render(quote, { format: "svg" }));
await check("GIF", () => studio.render({ template: "stat", props: { value: 4200, label: "renders", suffix: "+" } }, { format: "gif" }));
await check("PDF (takumi-pdf wasm)", () => studio.render(quote, { format: "pdf" }));
for (const format of ["mp4", "webm"] as const) {
  await check(`Held frames ${format}`, async () => {
    const r = await studio.render({ size: "640x360", duration: 4, fps: 30, layers: [
      { type: "shape", background: "$colors.accent", start: 1.5, end: 3 },
    ] }, { format });
    const url = URL.createObjectURL(new Blob([new Uint8Array(r.data)], { type: r.mime }));
    try {
      const media = await studio.backend.probe(url);
      if (Math.abs(media.duration - 4) > 0.01) throw new Error(`Duration ${media.duration}`);
      const pixels = [];
      for (const t of [1.45, 1.51, 2.95, 3.01]) {
        const frame = await studio.backend.videoFrameAt(url, t, { width: 16, height: 16, fit: "fill" });
        if (!frame) throw new Error(`No picture at ${t}`);
        pixels.push(frame.data[1]!);
      }
      if (Math.abs(pixels[0]! - pixels[1]!) < 10 || Math.abs(pixels[1]! - pixels[2]!) > 5 || Math.abs(pixels[0]! - pixels[3]!) > 5) {
        throw new Error(`Incorrect cuts: ${pixels}`);
      }
    } finally {
      URL.revokeObjectURL(url);
    }
    return r;
  });
}
await check("MP4 + video decode (Mediabunny)", () => studio.render({ template: "announcement", props: { headline: "WebCodecs", media: "/examples/media/clip.mp4" } }, { format: "mp4", size: "reel", scale: 0.4 }));
await check("MP4 + audio mix (OfflineAudioContext)", () => studio.render({ duration: 2, layers: [{ type: "text", text: "Audio", position: "center", size: 120, enter: "pop" }], audio: [{ src: "/examples/media/music.mp3", fadeOut: 0.5 }] }, { format: "mp4", size: "square", scale: 0.4 }));
await check("WebM (VP9)", () => studio.render({ duration: 1, layers: [{ type: "video", src: "/examples/media/clip.mp4", trim: [1, 2] }] }, { format: "webm", size: "hd", scale: 0.4 }));
await check("HTML/CSS layer with @keyframes", () => studio.render({ size: "600x300", duration: 1, css: ".b{width:120px;height:120px;background:conic-gradient(#ff6b4a,#2a1b5c,#ff6b4a);border-radius:24px;animation:s 1s linear both} @keyframes s{to{rotate:180deg}}", layers: [{ type: "node", html: `<div style="padding:60px 240px"><div class="b"></div></div>` }] }, { format: "mp4", scale: 0.5 }));

// Exercise the complete encode → decode path. Count actual Takumi paints, so a
// silent fallback to full-frame software rendering cannot pass this check.
for (const [name, scene] of [
  ["transform", { layers: [
    { type: "shape", fill: "$colors.primary", width: 120, height: 75, x: 48, y: 66,
      keyframes: [{ at: 0, x: 0, rotate: 0 }, { at: 1, x: 180, rotate: 120, ease: "linear" }] },
  ] }],
  ["video", { layers: [
    { type: "video", src: "/examples/media/clip.mp4", width: 320, height: 180, position: "center", margin: 0, volume: 0 },
    { type: "text", text: "Optical", size: 45, position: "bottom-left" },
  ] }],
  ["CSS", { css: ".card{width:100px;height:60px;background:$colors.primary;animation:slide 1s linear both}@keyframes slide{from{translate:0 0}to{translate:200px 100px}}",
    layers: [{ type: "node", html: '<div class="card"></div>' }] }],
] as const) {
  await check(`WebGL2 compositor ${name}`, async () => {
    const input = { size: "480x270", duration: 1, fps: 24, ...scene } as any;
    const render = studio.backend.render;
    let paints = 0;
    const urls: string[] = [];
    const times: number[] = [];
    try {
      for (const enabled of [false, true]) {
        studio.compositor = enabled;
        paints = 0;
        studio.backend.render = function (...args) { paints++; return render.apply(this, args); };
        const result = await studio.render(input, { format: "mp4", fresh: true, frames: [3, 22] });
        times.push(Math.round(result.ms));
        urls.push(URL.createObjectURL(new Blob([new Uint8Array(result.data)], { type: result.mime })));
      }
      if (paints > 3) throw new Error(`Expected cached layers, got ${paints} paints`);
      let worst = 0;
      for (const t of [0, 0.25, 0.55, 0.73]) {
        const [a,b] = await Promise.all(urls.map(url => studio.backend.videoFrameAt(url, t, { width: 240, height: 136, fit: "fill" })));
        if (!a || !b) throw new Error("Missing decoded frame");
        let error = 0;
        for (let i = 0; i < a.data.length; i++) error += Math.abs(a.data[i]! - b.data[i]!);
        worst = Math.max(worst, error / (a.width * a.height * 3));
      }
      if (worst > 4) throw new Error(`Worst mean channel error ${worst.toFixed(2)}`);
      return `${times.join(" → ")} ms, ${paints} paints for 19 frames, mean error ≤ ${worst.toFixed(2)}/255`;
    } finally {
      studio.compositor = true;
      studio.backend.render = render;
      urls.forEach(url => URL.revokeObjectURL(url));
    }
  });
}

// Drawing APIs as source layers
const src = (source: string) => ({ size: "640x360", duration: 1, layers: [{ id: "s", type: "source" as const, source }, { type: "text" as const, text: source, color: "#fff", position: "bottom-left" as const, size: 40 }] });
await check("OffscreenCanvas 2D source", () => studio.render(src("canvas2d"), { at: 0.3 }));
await check("WebGL source (shader)", () => studio.render(src("webgl"), { at: 0.3 }));
await check("WebGL2 source (shader)", () => studio.render(src("webgl2"), { at: 0.3 }));
await check("WebGL source → MP4 (per-frame)", () => studio.render(src("webgl"), { format: "mp4", scale: 0.5 }), { keep: false });
await check("WebGPU source", () => studio.render(src("webgpu"), { at: 0.3 }), { optional: true });

// Web Worker: the whole studio off the main thread
await check("Runs in a Web Worker", () => new Promise<string>((resolve, reject) => {
  const w = new Worker("/test/browser/worker.js", { type: "module" });
  w.onmessage = (e) => (e.data.ok ? resolve(`${e.data.bytes} bytes in ${e.data.ms} ms`) : reject(new Error(e.data.error)));
  w.onerror = (e) => reject(new Error(e.message));
  w.postMessage({ brand });
}));

(window as any).__checks = checks;
(window as any).__done = true;
