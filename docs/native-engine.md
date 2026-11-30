# Native engine

`@reallygoodwork/optical/native` is a drop-in replacement for the Node backend. It renders and encodes in-process, in Rust, instead of piping raw frames to an ffmpeg subprocess. The scene format, templates, tokens, edits, validation, agent tools and the HTTP handler are all unchanged.

```ts
import { createNativeStudio, loadBrand } from "@reallygoodwork/optical/native";

const studio = createNativeStudio({ brand: await loadBrand("brand.json") });
const clip = await studio.render(scene, { format: "mp4" });
```

The CLI and MCP server use it automatically once it is built. Set `OPTICAL_ENGINE=legacy` to force the old path.

## Install

`npm install @reallygoodwork/optical` also installs a prebuilt engine for:
- Linux x64 and arm64 (glibc 2.31+: Debian 11, Ubuntu 20.04, Amazon Linux 2023 and newer)
- macOS on Apple silicon and Intel

These builds have no x264 (OpenH264 only, no GPL code). Each ships `THIRD_PARTY_LICENSES.md`. `engineSource()` tells you where the engine was loaded from.

## Build

To build it yourself (other platforms, musl/Alpine, or x264's smaller files), you need Rust 1.91+. A local build in `engine/optical-engine.node` takes precedence over the prebuilt package. There are two flavours:

```bash
# Default: x264 (best compression) with OpenH264 as the fallback.
sudo apt-get install -y libx264-dev ffmpeg   # x264 headers to build; ffmpeg still decodes source video and mixes audio
npm run build:engine                         # → engine/optical-engine.node

# Permissive: OpenH264 only. No GPL code in the binary, no libx264 needed anywhere.
npm run build:engine:permissive

npm run test:native                          # output parity against the legacy engine
```

**Choosing the encoder at runtime.** `backend: { encoder }`, or env `OPTICAL_ENCODER`, takes `"auto"`, `"x264"` or `"openh264"`.

`"auto"` (the default) uses x264 when two things are true: the engine was built with it, and `libx264.so.<build>` is installed on the machine. Otherwise it uses OpenH264.

x264 is opened at runtime rather than linked. An engine built with x264 still loads on a machine without libx264; it just encodes with OpenH264 there. Only the exact x264 ABI build the engine was compiled against is accepted.

Two diagnostics:
- `loadEngine().encoders()` lists what's usable on this machine.
- `OPTICAL_DISABLE_X264=1` simulates a machine without libx264.

Without the built addon, `createNativeStudio` throws a clear error and `nativeAvailable()` returns `false`. The CLI then falls back to the legacy engine.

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
6. **Layer compositor.** This is what browsers do for transform animations:
   - Each top-level layer is rasterized once at its rest pose and cached by content.
   - Frames are composited from the cached rasters with that frame's translate, scale, rotate and opacity. Compositing is bilinear, premultiplied, and done in 16-row bands so rows stay in cache.
   - Only layers whose *content* changes are rasterized again: typewriter text, HTML with CSS `@keyframes`, video frames.
   - A layer above scale 1 (Ken Burns, `pop` overshoot) is drawn once at its peak scale and composited down, so it is never upscaled. Settled frames use the exact rest raster.
   - An opaque full-frame layer hides everything beneath it, so the layers under it are skipped.
   - Scenes with blend modes, `backdrop-filter` or transform overrides in `style` fall back to whole-frame rendering automatically.
   - Turn it off with `backend: { compositor: false }` or `OPTICAL_COMPOSITOR=0`.
7. **Native chunk join.** `studio.join()` concatenates the engine's own MP4 chunks on one timeline without the ffmpeg concat demuxer.

Unchanged: stills (PNG/JPEG/WebP) are byte-identical to legacy because both use Takumi 2.22.1. GIF/APNG/animated WebP, SVG, PDF, Typst, WebM, `measure` and source video decoding all go through the existing paths.

## Tuning

| Option (`createNativeStudio({ backend })`) | Env | Default | Meaning |
|---|---|---|---|
| `memoryBudgetMB` | `OPTICAL_MEMORY_MB` | ½ RAM or cgroup limit | Process-wide budget for native jobs |
| `maxJobs` | `OPTICAL_MAX_JOBS` | cores / 2 | Video encoders running at once; others queue |
| `encoderThreads` | `OPTICAL_X264_THREADS` | min(4, cores) | x264 threads per job |
| `constantFrameRate` | | `false` | Code every frame (CFR) instead of holding repeats |
| `compositor` | `OPTICAL_COMPOSITOR` | `true` | Composite cached layers instead of rasterizing whole frames |
| `bframes` | | 0 VFR / 3 CFR | x264 B-frames |
| `x264Preset` | | `veryfast` | x264 preset |
| `encoder` | `OPTICAL_ENCODER` | `auto` | `x264`, `openh264`, or `auto` (x264 if built in and installed) |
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

Measured on a 4-vCPU Xeon @ 2.1 GHz (16 GB) with Node 22, median of 3 cold runs. Raw numbers are in [`bench/results/full-run.json`](../bench/results/full-run.json).

| Case | Legacy wall | Native wall | Speed-up | Legacy CPU | Native CPU | CPU saved | Legacy size | Native size | Legacy peak RSS | Native peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| OG card PNG 1200×630 | 17 ms | 22 ms | **0.8×** | 20 ms | 20 ms | 1.0× | 10 KB | 10 KB | 91 MB | 127 MB |
| Quote JPEG 1080² | 46 ms | 41 ms | **1.1×** | 40 ms | 40 ms | 1.0× | 39 KB | 39 KB | 100 MB | 121 MB |
| Three sizes, PNG | 31 ms | 26 ms | **1.2×** | 50 ms | 50 ms | 1.0× | 18 KB | 18 KB | 104 MB | 147 MB |
| PDF page | 127 ms | 129 ms | **1.0×** | 160 ms | 160 ms | 1.0× | 5 KB | 5 KB | 109 MB | 121 MB |
| Stat GIF 2 s → 720² | 132 ms | 145 ms | **0.9×** | 350 ms | 390 ms | 0.9× | 96 KB | 96 KB | 111 MB | 124 MB |
| Quote MP4 5 s 1080² | 841 ms | 241 ms | **3.5×** | 2.16 s | 570 ms | 3.8× | 28 KB | 28 KB | 458 MB | 303 MB |
| Story MP4 6 s 1080×1920, text motion | 1.41 s | 371 ms | **3.8×** | 3.93 s | 910 ms | 4.3× | 58 KB | 54 KB | 636 MB | 416 MB |
| Story MP4 6 s + music track | 1.65 s | 634 ms | **2.6×** | 4.51 s | 1.17 s | 3.9× | 201 KB | 194 KB | 696 MB | 410 MB |
| Story MP4 6 s 1080×1920, video background | 4.28 s | 2.27 s | **1.9×** | 11.36 s | 6.93 s | 1.6× | 1020 KB | 1.05 MB | 723 MB | 593 MB |
| Same, half-res draft (scale 0.5) | 1.69 s | 1.00 s | **1.7×** | 3.72 s | 2.53 s | 1.5× | 410 KB | 432 KB | 351 MB | 332 MB |
| HTML/CSS layer MP4 3 s, @keyframes | 470 ms | 333 ms | **1.4×** | 1.20 s | 880 ms | 1.4× | 39 KB | 43 KB | 381 MB | 332 MB |
| Contact sheet of a video scene | 402 ms | 369 ms | **1.1×** | 750 ms | 700 ms | 1.1× | 353 KB | 353 KB | 177 MB | 193 MB |
| Demons Keeper 10 s 1080², HTML conveyor | 8.43 s | 5.60 s | **1.5×** | 28.38 s | 16.48 s | 1.7× | 1.42 MB | 1.56 MB | 554 MB | 559 MB |
| Demons Summon 12 s 1080×1920, 49 layers | 7.95 s | 5.30 s | **1.5×** | 26.45 s | 14.13 s | 1.9× | 1.74 MB | 2.05 MB | 860 MB | 603 MB |

**Load: 16 × `story-mp4` submitted at once to one process**

| Engine | Batch wall | Throughput | CPU | Peak RSS (process tree) | Failures |
|---|---:|---:|---:|---:|---:|
| legacy | 18.45 s | 52 / min | 68.63 s | 7048 MB | 0 |
| native | 4.17 s | 230 / min | 13.78 s | 610 MB | 0 |

How to read it:
- **Stills, PDF, GIF and contact sheets are unchanged.** Both engines use Takumi 2.22.1, and the output is byte-identical.
- **Native peak RSS for a single still is ~20–40 MB higher.** It loads both the JS Takumi binding (used for text measurement) and the engine.
- **VFR output is slightly larger for some clips.** It is coded without B-frames, so that ffmpeg-based re-encoders keep the timing. Pass `constantFrameRate: true` for B-frames.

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
- **Compositor:**
  - Rotating, scaling, popping, rising and fading layers: SSIM ≥ 0.99 against legacy, at `scale` 1 and 0.5.
  - Compositor on vs off: SSIM ≥ 0.995.
  - Both Demons reels: SSIM ≥ 0.98 against legacy.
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
- **Scenes where every frame is unique** (the Demons reels) improved ~1.6× with the layer compositor. What's left differs per reel:
  - *Keeper:* Takumi re-laying-out its CSS-animated HTML layer every frame, about 38 ms each. That's Takumi's own layout and paint, so it can't be cached.
  - *Summon:* x264 coding 360 unique 1080×1920 frames, plus compositing several full-frame layers per frame. Compositing is at memory bandwidth on this VM (~1 ns/px to shift a layer, ~3 ns/px to rotate one, on 4 threads).

Next steps, in order of expected payoff:

1. **Incremental layout for HTML layers with CSS animations**, inside Takumi: reuse layout when an animation only changes paint properties (transform, opacity, colour). This is Keeper's bottleneck.
2. **Hardware encode** (NVENC / VideoToolbox / VA-API) where available. On real footage and unique-frame reels, x264 is now the largest single cost.
3. **Native video decode** (FFmpeg's libraries in-process, or hardware decode), to drop the remaining ffmpeg subprocesses.
4. **SIMD compositing / GPU compositing.** Compositing is bandwidth-bound per layer. Banding already keeps rows in cache, so further gains need wider vectors or the GPU.

## Licensing

| Build | H.264 encoder | Licence of the binary you can distribute |
|---|---|---|
| `npm run build:engine:permissive` | OpenH264 (Cisco, BSD-2-Clause), compiled from source | Permissive (MIT + BSD notices). No GPL code. |
| `npm run build:engine` | x264, opened at runtime, plus OpenH264 | The binary contains bindings to x264 and loads it, so treat distributed binaries as GPL-2.0, or license x264 commercially. |

The libraries' licences cover the code. **H.264 patents** are a separate matter and apply to every H.264 encoder, including ffmpeg's. Generating video on your own servers is the usual low-risk case. Shipping an encoder in a product at volume is where pool licensing comes in.

Cisco covers OpenH264 royalties only for its *prebuilt* binaries downloaded at runtime. The OpenH264 crate supports that mode (`libloading` feature), but this engine compiles from source. Get legal advice before distributing at scale.

**Measured trade-off** (same scenes; SSIM is against the legacy encode):

| | x264 | OpenH264 |
|---|---:|---:|
| Story MP4, 6 s 1080×1920, text motion | 366 ms · 54 KB · 0.9996 | 290 ms · 77 KB · 0.9994 |
| Story MP4 with video background | 2.29 s · 1.08 MB · 0.994 | 2.28 s · 1.29 MB · 0.993 |

OpenH264 encodes Constrained Baseline: no B-frames and no CABAC. That makes files 20–40% larger at the same quality, at similar or better speed.
