# Native engine

`@reallygoodwork/optical/native` is a drop-in replacement for the Node backend. It renders and encodes in-process, in Rust, instead of piping raw frames to an ffmpeg subprocess. The scene format, templates, tokens, edits, validation, agent tools and the HTTP handler are all unchanged.

```ts
import { createNativeStudio, loadBrand } from "@reallygoodwork/optical/native";

const studio = createNativeStudio({ brand: await loadBrand("brand.json") });
const clip = await studio.render(scene, { format: "mp4" });
```

The CLI and MCP server use it automatically once it is built. Set `OPTICAL_ENGINE=legacy` to force the old path.

## Build

The engine needs Rust (1.91+) and the libx264 headers:

```bash
sudo apt-get install -y libx264-dev ffmpeg   # ffmpeg is still used to decode source video and mix audio
npm run build:engine                         # → engine/optical-engine.node
npm run test:native                          # output parity against the legacy engine
```

Without the built addon, `createNativeStudio` throws a clear error and `nativeAvailable()` returns `false`.

## What changed, and why

Profiling the legacy engine showed that rasterization wasn't the bottleneck. Takumi draws a 1080×1920 frame in about 5 ms. The cost was in everything around it:

| Legacy cost (6 s story, 1080×1920) | Share |
|---|---|
| x264 in an ffmpeg subprocess, encoding all 180 frames, including ~144 identical held frames at ~17 ms CPU each | ~75% |
| RGBA → YUV in swscale, plus 1.5 GB of raw RGBA through a pipe | ~15% |
| Takumi raster for the 36 unique frames | ~10% |

Memory had a second cause. Every job kept up to 16 frames (8 MB each at 1080×1920) in the JS heap, plus its own ffmpeg/x264 process with frame threads and lookahead. Peak memory therefore grew linearly with the number of concurrent jobs, with nothing to stop it. 16 parallel story renders peaked at about 7 GB.

The native engine changes the following:

1. **Held frames are not encoded.** The MP4 is muxed by the engine with per-sample durations, so a headline that settles after 0.8 s becomes one coded picture lasting several seconds. One held frame per second, and the last two frames, are still coded. Without those, ffmpeg-based re-encoders (upload pipelines) cut the clip where the motion stops, and a test guards against that. Pass `backend: { constantFrameRate: true }` to code every frame.
2. **In-process encoding.** Takumi draws a frame, Rust converts it to BT.709 I420 (parallel, fixed-point), and libx264 encodes it, all in the same address space. No pipe, no swscale, and no frame buffers in the JS heap.
3. **Background video is composited in YUV.** ffmpeg decodes, crops, scales and zooms the background straight to `yuv420p` at output size. Takumi draws only the overlay above it, which is usually static and therefore deduplicated. The engine blends it in YUV over the overlay's bounding box only.
4. **Admission control.** Every job reserves its estimated working set, and a video job also takes an encoder slot, before it starts. When the budget is spent, jobs wait asynchronously in a queue rather than allocating. Waiting never occupies a worker thread. Defaults: half of RAM (or the cgroup limit) and `cores / 2` concurrent encoders. More encoders than that added memory but no throughput in measurements.
5. **Allocator tuning.** glibc's dynamic mmap threshold made RSS ratchet up render after render (167 → 201 → 277 MB). Pinning it at 4 MB keeps steady-state RSS flat (~110 MB).
6. **Native chunk join.** `studio.join()` concatenates the engine's own MP4 chunks on one timeline without the ffmpeg concat demuxer.

Unchanged: stills (PNG/JPEG/WebP) are byte-identical to legacy because both use Takumi 2.22.1. GIF/APNG/animated WebP, SVG, PDF, Typst, WebM, `measure` and source video decoding all go through the existing paths.

## Tuning

| Option (`createNativeStudio({ backend })`) | Env | Default | Meaning |
|---|---|---|---|
| `memoryBudgetMB` | `OPTICAL_MEMORY_MB` | ½ RAM or cgroup limit | Process-wide budget for native jobs |
| `maxJobs` | `OPTICAL_MAX_JOBS` | cores / 2 | Video encoders running at once; others queue |
| `encoderThreads` | `OPTICAL_X264_THREADS` | min(4, cores) | x264 threads per job |
| `constantFrameRate` | | `false` | Code every frame (CFR) instead of holding repeats |
| `bframes` | | 0 VFR / 3 CFR | x264 B-frames |
| `x264Preset` | | `veryfast` | x264 preset |
| | `OPTICAL_MMAP_THRESHOLD_KB` | 4096 | glibc mmap threshold (see above) |

## Benchmarks

```bash
npm run bench                   # every case, both engines, 3 cold runs, median
npm run bench -- --stress 16    # plus 16 identical renders at once (memory under load)
npm run bench -- --cases story-mp4,og-png --runs 5 --warm 5
npm run bench:check             # assert bench/thresholds.json; exits 1 on regression
npm run test:native             # output parity (bytes for stills, structure + SSIM for video)
```

How it measures:
- Each measurement runs in a fresh child process.
- The parent samples the child's whole process tree (node plus any ffmpeg) every 5 ms for peak RSS.
- The child reports CPU from `/proc/self/stat`, including reaped children, so ffmpeg's CPU counts.
- Wall time excludes process start and warm-up.

The corpus is in [`bench/cases.ts`](../bench/cases.ts): stills, PDF, GIF, text motion, music, background video, half-res drafts, HTML/CSS `@keyframes`, contact sheets, and two Demons reels.

### Results

BENCH_RESULTS

### What the tests check

[`test/native.test.ts`](../test/native.test.ts) runs both engines on the same scenes:

- **Stills, scaled and odd-sized stills, video-frame stills and contact sheets:** byte-identical.
- **Text-motion MP4:**
  - H.264 High, yuv420p, tagged BT.709.
  - Same dimensions and duration as legacy.
  - The same 180 frames once resampled to the scene's rate.
  - SSIM ≥ 0.99 against the legacy encode.
  - No larger than legacy + 10%.
- **Re-encode:** a clip re-encoded with ffmpeg (as upload pipelines do) keeps its full duration.
- **CFR mode:** every frame coded at a constant rate.
- **Background video with Ken Burns, picture-in-picture video, and HTML/CSS `@keyframes`:** SSIM ≥ 0.98–0.99.
- **Audio:** AAC mixed under the picture.
- **Chunked render + join:** the exact frame count.
- **Odd output size:** cropped to even.
- **Formats the engine doesn't encode itself** (GIF, WebM, PDF, SVG) still work.
- **Parallel load:** every job finishes and every reservation is returned, including after an abort.

## About "100×"

Here is what the measurements say about where a much bigger multiple would have to come from.

- **Stills are already about 10–20 ms, and almost all of that is Takumi layout + paint.** Both engines use the same rasterizer, so stills show no change. The remaining lever for stills is the cache, which already makes repeats < 1 ms.
- **Text and motion video improved ~3× in wall time and CPU.** What's left is x264 coding the frames that actually move, plus Takumi drawing them. Both are real work.
- **Background video is bounded by x264 coding every frame of real footage.** Encoding 180 frames of 1080×1920 at `veryfast` costs ~3.5 s of CPU even with nothing else in the pipeline.
- **Under load the gains multiply.** Legacy memory grows linearly with concurrent jobs. Native memory is bounded by admission control, so the same box handles ~3.4× the throughput in ~1/14 of the memory, and it can't be pushed into OOM by a burst.
- **Scenes where every frame is unique** (CSS `@keyframes` on scene time, or a full-frame pattern with a continuous Ken Burns) are bound by Takumi's per-frame paint, about 50–100 ms of CPU per 1080² frame for the Demons reels. Swapping their SVG patterns for pre-rasterized bitmaps made them slower, not faster. The cost is painting large transformed layers, not parsing vectors.

Next steps, in order of expected payoff:

1. **A layer compositor.** Rasterize each layer once at identity, then composite moving layers per frame with an affine blit and opacity. This is how browsers animate transforms. The motion presets (`fade`, `rise`, `drop`, `slide-*`, `zoom`, `pop`) and transform keyframes are all compositor-friendly. Only layers whose *content* changes (typewriter, `@keyframes` CSS, video) would be re-rasterized. This is the step that would move the Demons reels by an order of magnitude.
2. **Native video decode** (e.g. FFmpeg's libraries in-process, or hardware decode) to drop the remaining ffmpeg subprocesses.
3. **Hardware encode** (NVENC / VideoToolbox / VA-API) where available, for real-footage backgrounds.

## Licensing note

libx264 is GPL-2.0. The engine links it dynamically from the system. The source in this repository stays MIT, but a *distributed binary* of the addon is a combined work with a GPL library. Before shipping prebuilt `.node` files, either distribute them under GPL terms, license x264 commercially, or add a permissively licensed encoder backend (e.g. OpenH264, BSD).
