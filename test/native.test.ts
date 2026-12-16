/**
 * Output parity: the native engine must produce what the legacy engine produces.
 * Stills byte-for-byte; video by structure (codec, size, duration, frame count once resampled to
 * the scene's frame rate) and by SSIM against the legacy encode. Skipped when the engine isn't built
 * (`npm run build:engine`).
 */
import { test, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeStudio, loadBrand, type NodeStudio } from "../src/node/index.js";
import { createNativeStudio, nativeAvailable, loadEngine } from "../src/native/index.js";

const CLIP = "examples/media/clip.mp4";
const MUSIC = "examples/media/music.mp3";
const tmp = mkdtempSync(join(tmpdir(), "optical-native-"));
const file = (data: Uint8Array, ext: string) => {
  const f = join(tmp, `${Math.random().toString(36).slice(2)}.${ext}`);
  writeFileSync(f, data);
  return f;
};
const probe = (data: Uint8Array) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-print_format", "json", "-show_streams", "-show_format", file(data, "mp4")]).toString());
/** Decoded frames once resampled to a constant `fps` (what a player shows). */
const cfrFrames = (data: Uint8Array, fps: number) => {
  const out = spawnSync("ffmpeg", ["-v", "error", "-i", file(data, "mp4"), "-an", "-vf", `fps=${fps}`, "-fps_mode", "cfr", "-f", "framecrc", "-"]).stdout.toString();
  return out.split("\n").filter((l) => /^\d/.test(l)).length;
};
/** Mean SSIM of `a` against reference `b`, both resampled to `fps`. */
const ssim = (a: Uint8Array, b: Uint8Array, fps: number) => {
  const r = spawnSync("ffmpeg", ["-i", file(a, "mp4"), "-i", file(b, "mp4"), "-lavfi", `[0:v]fps=${fps},setpts=PTS-STARTPTS[a];[1:v]fps=${fps},setpts=PTS-STARTPTS[b];[a][b]ssim`, "-f", "null", "-"]);
  const m = /All:([\d.]+)/.exec(r.stderr.toString());
  assert.ok(m, r.stderr.toString().slice(-500));
  return Number(m[1]);
};
const story = { template: "announcement", props: { headline: "Launch day", eyebrow: "New", subline: "Everything is 20% off", cta: "Shop now" } };

describe("native engine", { skip: !nativeAvailable() && "native engine not built (npm run build:engine)" }, () => {
  let legacy: NodeStudio, native: NodeStudio;
  before(async () => {
    const brand = await loadBrand("examples/brand/brand.json");
    legacy = createNodeStudio({ brand, memoryCacheMB: 0 });
    native = createNativeStudio({ brand, memoryCacheMB: 0 });
    await Promise.all([legacy.warm(), native.warm()]);
  });

  test("stills are byte-identical to legacy (png, jpeg, webp)", async () => {
    for (const [input, format] of [
      [{ template: "title-card", props: { title: "Hello", kicker: "Test" } }, "png"],
      [{ template: "quote-card", props: { quote: "Same pixels.", author: "Scout" } }, "jpeg"],
      [story, "webp"],
      [{ template: "stat", props: { value: 42, label: "units" } }, "png"],
    ] as const) {
      const [a, b] = await Promise.all([native.render(input as any, { format }), legacy.render(input as any, { format })]);
      assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)), `${format} differs`);
    }
  });

  test("scaled and odd-sized stills match legacy", async () => {
    const input = { template: "quote-card", props: { quote: "Half" } };
    const [a, b] = await Promise.all([native.render(input, { scale: 0.5 }), legacy.render(input, { scale: 0.5 })]);
    assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)));
    const odd = { size: { width: 333, height: 201 }, layers: [{ type: "text" as const, text: "Odd", position: "center" as const }] };
    const [c, d] = await Promise.all([native.render(odd), legacy.render(odd)]);
    assert.ok(Buffer.from(c.data).equals(Buffer.from(d.data)));
  });

  test("still from a video frame matches legacy", async () => {
    const input = { template: "announcement", props: { headline: "Frame", media: CLIP } };
    const [a, b] = await Promise.all([native.render(input), legacy.render(input)]);
    assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)));
  });

  test("contact sheet matches legacy", async () => {
    const input = { template: "announcement", props: { headline: "Sheet", media: CLIP } };
    const [a, b] = await Promise.all([native.preview(input), legacy.preview(input)]);
    assert.deepEqual([a.width, a.height, a.times], [b.width, b.height, b.times]);
    assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)));
  });

  test("text-motion MP4: H.264 High, same size and duration, same frames once resampled, SSIM ≥ 0.99", async () => {
    const [a, b] = await Promise.all([native.render(story, { format: "mp4" }), legacy.render(story, { format: "mp4" })]);
    const pa = probe(a.data), v = pa.streams.find((s: any) => s.codec_type === "video");
    assert.equal(v.codec_name, "h264");
    assert.equal(v.profile, "High");
    assert.equal(v.pix_fmt, "yuv420p");
    assert.deepEqual([v.width, v.height], [1080, 1920]);
    assert.equal(v.color_space, "bt709");
    assert.ok(Math.abs(Number(pa.format.duration) - 6) < 0.02, `duration ${pa.format.duration}`);
    // held frames are one long sample each: far fewer coded frames than the 180 shown
    assert.ok(Number(v.nb_read_frames) < 90, `coded ${v.nb_read_frames}`);
    assert.equal(cfrFrames(a.data, 30), cfrFrames(b.data, 30));
    assert.equal(a.frames, 180);
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.99, `SSIM ${s}`);
    assert.ok(a.data.byteLength <= b.data.byteLength * 1.1, `native ${a.data.byteLength} B vs legacy ${b.data.byteLength} B`);
  });

  test("re-encoding the output (as upload pipelines do) keeps the full duration", async () => {
    const r = await native.render({ template: "quote-card", props: { quote: "Still here at the end." } }, { format: "mp4" });
    const out = join(tmp, "reencoded.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file(r.data, "mp4"), "-c:v", "libx264", "-preset", "ultrafast", out]);
    const d = Number(JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", out]).toString()).format.duration);
    assert.ok(Math.abs(d - 5) < 0.05, `re-encoded duration ${d}`);
  });

  test("constantFrameRate: every frame coded at a fixed rate", async () => {
    const brand = await loadBrand("examples/brand/brand.json");
    const cfr = createNativeStudio({ brand, memoryCacheMB: 0, backend: { constantFrameRate: true } });
    const r = await cfr.render({ template: "quote-card", props: { quote: "Steady." } }, { format: "mp4", fps: 24 });
    const v = probe(r.data).streams[0];
    assert.equal(Number(v.nb_read_frames), 120);
    assert.equal(v.avg_frame_rate, "24/1");
  });

  test("background video + Ken Burns: SSIM ≥ 0.98 vs legacy, every frame coded", async () => {
    const input = { template: "announcement", props: { headline: "Launch day", media: CLIP } };
    const [a, b] = await Promise.all([native.render(input, { format: "mp4" }), legacy.render(input, { format: "mp4" })]);
    const v = probe(a.data).streams.find((s: any) => s.codec_type === "video");
    assert.equal(Number(v.nb_read_frames), 180);
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.98, `SSIM ${s}`);
  });

  test("video layer that isn't a background (picture-in-picture) renders through the general path", async () => {
    const scene = { size: "square" as const, duration: 2, layers: [{ type: "shape" as const, fill: "#223" }, { type: "video" as const, src: CLIP, width: 600, height: 340, position: "center" as const, radius: 24, enter: "pop" as const }] };
    const [a, b] = await Promise.all([native.render(scene, { format: "mp4" }), legacy.render(scene, { format: "mp4" })]);
    assert.equal(cfrFrames(a.data, 30), 60);
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.98, `SSIM ${s}`);
  });

  test("HTML/CSS @keyframes layer: SSIM ≥ 0.99", async () => {
    const scene = { size: "og" as const, duration: 2, css: ".b{width:200px;height:200px;margin:80px;border-radius:32px;background:conic-gradient(red,blue);animation:s 2s linear both} @keyframes s{to{rotate:90deg}}", layers: [{ type: "node" as const, html: `<div class="b"></div>` }] };
    const [a, b] = await Promise.all([native.render(scene, { format: "mp4" }), legacy.render(scene, { format: "mp4" })]);
    assert.equal(cfrFrames(a.data, 30), 60);
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.99, `SSIM ${s}`);
  });

  test("compositor: rotating, scaling and popping layers match legacy (SSIM ≥ 0.99) at full and half scale", async () => {
    const scene = { size: "square" as const, duration: 2, layers: [
      { type: "shape" as const, fill: "#123" },
      { type: "text" as const, text: "Spin!", size: 120, color: "#fff", background: "#e44", padding: [20, 40] as [number, number], radius: 24, x: 600, y: 200, keyframes: [{ at: 0, rotate: -30, scale: 0.6 }, { at: 2, rotate: 30, scale: 1.3 }] },
      { type: "text" as const, text: "Pop", size: 90, position: "bottom-left" as const, enter: "pop" as const },
      { type: "text" as const, text: "Rise and fade", size: 60, position: "top-left" as const, enter: "rise" as const, exit: "fade" as const },
    ] };
    for (const scale of [1, 0.5]) {
      const [a, b] = await Promise.all([native.render(scene, { format: "mp4", scale }), legacy.render(scene, { format: "mp4", scale })]);
      const s = ssim(a.data, b.data, 30);
      assert.ok(s >= 0.99, `scale ${scale}: SSIM ${s}`);
    }
  });

  test("compositor on vs off: same picture", async () => {
    const brand = await loadBrand("examples/brand/brand.json");
    const off = createNativeStudio({ brand, memoryCacheMB: 0, backend: { compositor: false } });
    // continuous motion, so the compositor engages (it skips clips whose motion settles)
    const moving = { size: "reel" as const, duration: 2, layers: [
      { type: "shape" as const, fill: "linear-gradient(160deg, #123, #456)" },
      { type: "text" as const, text: "Drift", size: 140, color: "#fff", position: "center" as const, keyframes: [{ at: 0, x: -80, rotate: -4 }, { at: 2, x: 80, rotate: 4 }] },
      { type: "text" as const, text: "Static caption", size: 48, color: "#fff", position: "bottom-left" as const },
    ] };
    const [a, b] = await Promise.all([native.render(moving as any, { format: "mp4" }), off.render(moving as any, { format: "mp4" })]);
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.995, `SSIM ${s}`);
  });

  test("Demons reels (HTML @keyframes, patterns, wipes, 49 layers) match legacy", { timeout: 240_000 }, async () => {
    const brand = await loadBrand("examples/demons/brand.json");
    const [n, l] = [createNativeStudio({ brand, memoryCacheMB: 0 }), createNodeStudio({ brand, memoryCacheMB: 0 })];
    for (const name of ["demons-keeper-square", "demons-summon-reel"]) {
      const scene = JSON.parse(readFileSync(`examples/demons/scenes/${name}.json`, "utf8"));
      const [a, b] = await Promise.all([n.render(scene, { format: "mp4", frames: [0, 150] }), l.render(scene, { format: "mp4", frames: [0, 150] })]);
      const s = ssim(a.data, b.data, 30);
      assert.ok(s >= 0.98, `${name}: SSIM ${s}`);
    }
  });

  test("audio is mixed under the video", async () => {
    const scene = { size: "square" as const, duration: 3, layers: [{ type: "text" as const, text: "Sound", position: "center" as const, enter: "rise" as const }], audio: [{ src: MUSIC, fadeOut: 1 }] };
    const r = await native.render(scene, { format: "mp4" });
    const p = probe(r.data);
    assert.ok(p.streams.some((s: any) => s.codec_type === "audio" && s.codec_name === "aac"));
    assert.ok(Math.abs(Number(p.format.duration) - 3) < 0.1, `duration ${p.format.duration}`);
  });

  test("chunked render + join", async () => {
    const input = { template: "quote-card", props: { quote: "In parts." } };
    const { ranges, frames } = await (native as any).plan(input, 3);
    const chunks = await Promise.all(ranges.map((fr: [number, number]) => native.render(input, { format: "mp4", frames: fr }).then((r) => r.data)));
    const joined = await (native as any).join(input, chunks);
    const p = probe(joined);
    assert.ok(Math.abs(Number(p.format.duration) - frames / 30) < 0.05, `duration ${p.format.duration}`);
    assert.equal(cfrFrames(joined, 30), frames);
  });

  test("odd output size is cropped to even for H.264", async () => {
    const r = await native.render({ size: { width: 401, height: 301 }, duration: 1, layers: [{ type: "text", text: "Odd", position: "center", enter: "fade" }] }, { format: "mp4" });
    const v = probe(r.data).streams[0];
    assert.deepEqual([v.width, v.height], [400, 300]);
  });

  test("formats the engine doesn't encode fall back: GIF, WebM, PDF, SVG", async () => {
    const input = { template: "stat", props: { value: 7, label: "x" } };
    const gif = await native.render(input, { format: "gif" });
    assert.equal(new TextDecoder().decode(gif.data.slice(0, 3)), "GIF");
    const webm = await native.render({ template: "quote-card", props: { quote: "webm" } }, { format: "webm" });
    assert.equal(probe(webm.data).streams[0].codec_name, "vp9");
    assert.equal(new TextDecoder().decode((await native.render(input, { format: "pdf" })).data.slice(0, 5)), "%PDF-");
    assert.match(new TextDecoder().decode((await native.render(input, { format: "svg" })).data), /^<svg/);
  });

  test("parallel load: every job finishes and all reservations are returned", async () => {
    const jobs = Array.from({ length: 8 }, (_, i) => native.render({ template: "quote-card", props: { quote: `Job ${i}` } }, { format: "mp4", scale: 0.5 }));
    const rs = await Promise.all(jobs);
    assert.equal(new Set(rs.map((r) => r.key)).size, 8);
    for (const r of rs) assert.ok(r.data.byteLength > 1000);
    const m = loadEngine()!.memory();
    assert.equal(m.jobs, 0);
    assert.ok(m.reservedMb < 0.001, `still reserved: ${m.reservedMb} MB`);
  });

  test("an aborted render releases its reservation", async () => {
    const ac = new AbortController();
    const p = native.render(story, { format: "mp4", signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(p);
    const m = loadEngine()!.memory();
    assert.equal(m.jobs, 0);
  });
});

/**
 * OpenH264 (BSD) path: what a build without x264 (`npm run build:engine:permissive`), or a
 * machine without libx264, encodes with. Larger files than x264, same structure and timing.
 */
describe("native engine, OpenH264 encoder", { skip: !nativeAvailable() && "native engine not built" }, () => {
  let h264: NodeStudio, legacy: NodeStudio;
  before(async () => {
    const brand = await loadBrand("examples/brand/brand.json");
    h264 = createNativeStudio({ brand, memoryCacheMB: 0, backend: { encoder: "openh264" } });
    legacy = createNodeStudio({ brand, memoryCacheMB: 0 });
    await Promise.all([h264.warm(), legacy.warm()]);
  });

  test("text motion: Constrained Baseline, same duration and frames, SSIM ≥ 0.99", async () => {
    const [a, b] = await Promise.all([h264.render(story, { format: "mp4" }), legacy.render(story, { format: "mp4" })]);
    const v = probe(a.data).streams.find((s: any) => s.codec_type === "video");
    assert.equal(v.codec_name, "h264");
    assert.match(v.profile, /Baseline/);
    assert.equal(v.color_space, "bt709");
    assert.ok(Math.abs(Number(probe(a.data).format.duration) - 6) < 0.02);
    assert.equal(cfrFrames(a.data, 30), cfrFrames(b.data, 30));
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.99, `SSIM ${s}`);
    assert.ok(a.data.byteLength <= b.data.byteLength * 1.6, `openh264 ${a.data.byteLength} B vs legacy ${b.data.byteLength} B`);
  });

  test("background video: SSIM ≥ 0.98, every frame coded", async () => {
    const input = { template: "announcement", props: { headline: "Launch day", media: CLIP } };
    const [a, b] = await Promise.all([h264.render(input, { format: "mp4" }), legacy.render(input, { format: "mp4" })]);
    assert.equal(Number(probe(a.data).streams.find((s: any) => s.codec_type === "video").nb_read_frames), 180);
    const s = ssim(a.data, b.data, 30);
    assert.ok(s >= 0.98, `SSIM ${s}`);
  });

  test("re-encode keeps duration; chunked render + join", async () => {
    const input = { template: "quote-card", props: { quote: "BSD all the way down." } };
    const r = await h264.render(input, { format: "mp4" });
    const out = join(tmp, "re-openh264.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file(r.data, "mp4"), "-c:v", "libx264", "-preset", "ultrafast", out]);
    const d = Number(JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", out]).toString()).format.duration);
    assert.ok(Math.abs(d - 5) < 0.05, `re-encoded duration ${d}`);
    const { ranges, frames } = await (h264 as any).plan(input, 3);
    const chunks = await Promise.all(ranges.map((fr: [number, number]) => h264.render(input, { format: "mp4", frames: fr }).then((x) => x.data)));
    assert.equal(cfrFrames(await (h264 as any).join(input, chunks), 30), frames);
  });

  test("auto falls back to OpenH264 when libx264 isn't installed", () => {
    const code = `
      const { createNativeStudio, loadBrand, loadEngine } = await import(${JSON.stringify(new URL("../src/native/index.ts", import.meta.url).href)});
      const studio = createNativeStudio({ brand: await loadBrand("examples/brand/brand.json"), memoryCacheMB: 0 });
      const r = await studio.render({ template: "quote-card", props: { quote: "Fallback" } }, { format: "mp4" });
      console.log(JSON.stringify({ encoders: loadEngine().encoders(), bytes: r.data.byteLength }));`;
    const p = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, OPTICAL_DISABLE_X264: "1" } });
    assert.equal(p.status, 0, p.stderr.toString());
    const out = JSON.parse(p.stdout.toString().trim().split("\n").pop()!);
    assert.deepEqual(out.encoders, ["openh264"]);
    assert.ok(out.bytes > 1000);
  });
});

test("native compositor keeps decoded picture-in-picture, RGBA sources and CSS motion aligned", { skip: !nativeAvailable() }, async () => {
  const studio = createNativeStudio({ brand: await loadBrand("examples/brand/brand.json") });
  studio.registerSource("tile", ({ width, height, frame }) => {
    const pixels = new Uint8Array(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 10 * frame;
      pixels[i + 3] = 128;
    }
    return { width, height, data: pixels };
  });
  const scene = {
    size: "480x270", duration: 1, fps: 24,
    css: ".card{width:100px;height:60px;background:$colors.primary;animation:slide 1s linear both}@keyframes slide{from{translate:0 0}to{translate:200px 100px}}",
    layers: [
      { type: "video" as const, src: CLIP, width: 320, height: 180, position: "center" as const, margin: 0, volume: 0 },
      { type: "node" as const, html: '<div class="card"></div>' },
      { type: "source" as const, source: "tile", x: 300, y: 60, width: 100, height: 80 },
    ],
  };
  studio.compositor = false;
  const reference = await studio.render(scene, { format: "mp4", fresh: true });
  studio.compositor = true;
  const fast = await studio.render(scene, { format: "mp4", fresh: true });
  const similarity = ssim(reference.data, fast.data, 24);
  assert.ok(similarity >= 0.99, `SSIM ${similarity}`);
});
