/**
 * One benchmark measurement in a fresh process, so CPU (including ffmpeg children) and memory
 * belong to this case alone. Prints one JSON line.
 *   tsx bench/run-case.ts <legacy|native> <case> [--repeat N] [--parallel K]
 * --repeat: N sequential renders after warm-up (server steady state); reports each.
 * --parallel: K identical renders at once (load test); reports wall for the batch.
 */
import { CASES, makeStudio, type Engine } from "./cases.js";
import { cpuMsWithChildren } from "./proc.js";

const [engine, name] = process.argv.slice(2) as [Engine, string];
const arg = (k: string, d: number) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const repeat = arg("--repeat", 1), parallel = arg("--parallel", 1);
const c = CASES.find((x) => x.name === name);
if (!c) throw new Error(`unknown case ${name}; have ${CASES.map((x) => x.name).join(", ")}`);

const studio = await makeStudio(engine, c.brand);
await studio.warm();
const bytesOf = (r: any) => (Array.isArray(r) ? r : [r]).reduce((a: number, x: any) => a + x.data.byteLength, 0);
const cpu0 = cpuMsWithChildren();
const ms: number[] = [];
let bytes = 0, failures = 0, error = "";
const t0 = performance.now();
for (let i = 0; i < repeat; i++) {
  const t = performance.now();
  const rs = await Promise.allSettled(Array.from({ length: parallel }, () => c.run(studio)));
  ms.push(performance.now() - t);
  for (const r of rs) {
    if (r.status === "fulfilled") bytes = bytesOf(r.value);
    else { failures++; error = String((r.reason as Error)?.message ?? r.reason).slice(0, 300); }
  }
}
const wall = performance.now() - t0;
const cpu = cpuMsWithChildren() - cpu0;
console.log(JSON.stringify({ engine, name, ms, wall, cpu, bytes, failures, error, renders: repeat * parallel, heapMB: process.memoryUsage().heapUsed / 1e6 }));
