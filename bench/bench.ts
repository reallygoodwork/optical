/**
 * Speed + memory benchmark: legacy engine vs native engine on the same scenes.
 *
 *   npm run bench                         # every case, both engines, 3 cold runs each
 *   npm run bench -- --cases story-mp4,og-png --runs 5
 *   npm run bench -- --warm 5             # also: 5 back-to-back renders in one process
 *   npm run bench -- --stress 16          # also: 16 parallel story renders (memory under load)
 *   npm run bench -- --engines native     # one engine only
 *   npm run bench -- --json bench/results/run.local.json
 *   npm run bench:check                   # assert bench/thresholds.json (exit 1 on regression)
 *
 * Each measurement is a fresh child process. The parent samples the child's whole process tree
 * (node + any ffmpeg) every 5 ms for peak RSS, and the child reports CPU including its reaped
 * children. Wall time excludes process start-up and warm-up (fonts, wasm/addon load).
 */
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname } from "node:path";
import { CASES, type Engine } from "./cases.js";
import { treeRss } from "./proc.js";

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const jsonOut = opt("--json");
const checkFile = opt("--check");
const thresholds = checkFile ? JSON.parse(readFileSync(checkFile, "utf8")) : null;
const runs = Number(opt("--runs") ?? 3);
const warm = Number(opt("--warm") ?? 0);
const engines = (opt("--engines") ?? "legacy,native").split(",") as Engine[];
const only = opt("--cases")?.split(",") ?? (thresholds ? Object.keys(thresholds.cases) : undefined);
const stress = Number(opt("--stress") ?? thresholds?.stress?.parallel ?? 0);
const stressCase = opt("--stress-case") ?? thresholds?.stress?.case ?? "story-mp4";
const cases = CASES.filter((c) => !only || only.includes(c.name));

interface Sample { engine: Engine; name: string; ms: number[]; wall: number; cpu: number; bytes: number; failures: number; error: string; renders: number; peakMB: number }

function measure(engine: Engine, name: string, extra: string[] = [], env: Record<string, string> = {}): Promise<Sample> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", "bench/run-case.ts", engine, name, ...extra], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    let out = "", err = "", peak = 0;
    const t = setInterval(() => { try { peak = Math.max(peak, treeRss(p.pid)); } catch {} }, 5);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      clearInterval(t);
      const line = out.trim().split("\n").pop() ?? "";
      if (code !== 0 || !line.startsWith("{")) return reject(new Error(`${engine}/${name} exited ${code}: ${err.slice(-800)}`));
      resolve({ ...JSON.parse(line), peakMB: peak / 1048576 });
    });
  });
}

const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`);
const fmtB = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : `${(b / 1024).toFixed(0)} KB`);
const x = (a: number, b: number) => (b > 0 ? `${(a / b).toFixed(1)}×` : "—");

const host = `${cpus()[0]?.model?.trim()} × ${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(0)} GB, Node ${process.version}`;
console.log(`Host: ${host}\nRuns: ${runs} cold (median)${warm ? `, ${warm} warm` : ""}${stress ? `, stress ${stress}× ${stressCase}` : ""}\n`);

const results: Record<string, Partial<Record<Engine, { ms: number; cpu: number; bytes: number; peakMB: number; warmMs?: number }>>> = {};
for (const c of cases) {
  results[c.name] = {};
  for (const e of engines) {
    const ss: Sample[] = [];
    for (let i = 0; i < runs; i++) ss.push(await measure(e, c.name));
    const r: { ms: number; cpu: number; bytes: number; peakMB: number; warmMs?: number } = { ms: med(ss.map((s) => s.wall)), cpu: med(ss.map((s) => s.cpu)), bytes: ss[0]!.bytes, peakMB: Math.max(...ss.map((s) => s.peakMB)) };
    if (warm) r.warmMs = med((await measure(e, c.name, ["--repeat", String(warm)])).ms.slice(1));
    results[c.name]![e] = r;
  }
  const L = results[c.name]!.legacy, N = results[c.name]!.native;
  const line = (r?: typeof L) => (r ? `${fmtMs(r.ms).padStart(9)} cpu ${fmtMs(r.cpu).padStart(9)} ${fmtB(r.bytes).padStart(9)} rss ${r.peakMB.toFixed(0).padStart(4)} MB${r.warmMs !== undefined ? ` warm ${fmtMs(r.warmMs)}` : ""}` : "");
  console.log(`${c.name.padEnd(19)} ${L ? "legacy " + line(L) : ""}${L && N ? "\n" + " ".repeat(20) : ""}${N ? "native " + line(N) : ""}${L && N ? `   → ${x(L.ms, N.ms)} wall, ${x(L.cpu, N.cpu)} cpu, ${x(L.peakMB, N.peakMB)} mem` : ""}`);
}

// Markdown summary
let md = `| Case | Legacy wall | Native wall | Speed-up | Legacy CPU | Native CPU | CPU saved | Legacy size | Native size | Legacy peak RSS | Native peak RSS |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n`;
for (const c of cases) {
  const L = results[c.name]!.legacy, N = results[c.name]!.native;
  if (!L || !N) continue;
  md += `| ${c.label} | ${fmtMs(L.ms)} | ${fmtMs(N.ms)} | **${x(L.ms, N.ms)}** | ${fmtMs(L.cpu)} | ${fmtMs(N.cpu)} | ${x(L.cpu, N.cpu)} | ${fmtB(L.bytes)} | ${fmtB(N.bytes)} | ${L.peakMB.toFixed(0)} MB | ${N.peakMB.toFixed(0)} MB |\n`;
}

// Load test: many renders at once in one server process.
const stressRes: Partial<Record<Engine, Sample>> = {};
if (stress) {
  md += `\n**Load: ${stress} × \`${stressCase}\` submitted at once to one process**\n\n| Engine | Batch wall | Throughput | CPU | Peak RSS (process tree) | Failures |\n|---|---:|---:|---:|---:|---:|\n`;
  for (const e of engines) {
    const s = await measure(e, stressCase, ["--parallel", String(stress)]);
    stressRes[e] = s;
    const line = `| ${e} | ${fmtMs(s.wall)} | ${((s.renders / s.wall) * 1000 * 60).toFixed(0)} / min | ${fmtMs(s.cpu)} | ${s.peakMB.toFixed(0)} MB | ${s.failures} |`;
    md += line + "\n";
    console.log(`stress ${e}: ${stress}× ${stressCase} in ${fmtMs(s.wall)}, peak ${s.peakMB.toFixed(0)} MB, failures ${s.failures}${s.error ? " (" + s.error + ")" : ""}`);
  }
}
console.log("\n" + md);
if (jsonOut) {
  mkdirSync(dirname(jsonOut), { recursive: true });
  writeFileSync(jsonOut, JSON.stringify({ host, date: new Date().toISOString(), runs, warm, results, stress: stressRes }, null, 1));
}

if (thresholds) {
  const fails: string[] = [];
  for (const [name, t] of Object.entries<any>(thresholds.cases)) {
    const L = results[name]?.legacy, N = results[name]?.native;
    if (!L || !N) continue;
    if (t.minSpeedup && L.ms / N.ms < t.minSpeedup) fails.push(`${name}: speed-up ${(L.ms / N.ms).toFixed(2)}× < ${t.minSpeedup}×`);
    if (t.minCpuSaving && L.cpu / N.cpu < t.minCpuSaving) fails.push(`${name}: CPU saving ${(L.cpu / N.cpu).toFixed(2)}× < ${t.minCpuSaving}×`);
    if (t.maxSizeRatio && N.bytes / L.bytes > t.maxSizeRatio) fails.push(`${name}: output ${(N.bytes / L.bytes).toFixed(2)}× legacy size > ${t.maxSizeRatio}×`);
  }
  const st = thresholds.stress, SL = stressRes.legacy, SN = stressRes.native;
  if (st && SL && SN) {
    if (SL.wall / SN.wall < st.minThroughputRatio) fails.push(`stress: throughput ${(SL.wall / SN.wall).toFixed(2)}× < ${st.minThroughputRatio}×`);
    if (SL.peakMB / SN.peakMB < st.minMemoryRatio) fails.push(`stress: memory ${(SL.peakMB / SN.peakMB).toFixed(2)}× < ${st.minMemoryRatio}×`);
    if (SN.failures > st.maxFailures) fails.push(`stress: ${SN.failures} native failures`);
  }
  console.log(fails.length ? `\nFAILED thresholds:\n  ${fails.join("\n  ")}` : "\nAll thresholds met.");
  if (fails.length) process.exitCode = 1;
}
