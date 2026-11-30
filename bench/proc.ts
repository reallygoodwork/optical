/** Linux process accounting from /proc: CPU including reaped children (ffmpeg), and tree RSS. */
import { readFileSync, readdirSync } from "node:fs";

const TICK = 100; // USER_HZ on Linux

/** CPU ms of this process plus every child it has waited for (utime+stime+cutime+cstime). */
export function cpuMsWithChildren(): number {
  const f = readFileSync("/proc/self/stat", "utf8").split(") ")[1]!.split(" ");
  // fields after "comm)": state=0 … utime=11 stime=12 cutime=13 cstime=14
  return ((+f[11]! + +f[12]! + +f[13]! + +f[14]!) * 1000) / TICK;
}

/** Resident memory (bytes) of `pid` and all its descendants right now. */
export function treeRss(pid = process.pid): number {
  const kids = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = readFileSync(`/proc/${d}/stat`, "utf8");
      const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
      const ppid = +f[1]!;
      rss.set(+d, +f[21]! * 4096);
      (kids.get(ppid) ?? kids.set(ppid, []).get(ppid)!).push(+d);
    } catch {}
  }
  let total = 0;
  const stack = [pid];
  while (stack.length) {
    const p = stack.pop()!;
    total += rss.get(p) ?? 0;
    stack.push(...(kids.get(p) ?? []));
  }
  return total;
}

/** Sample tree RSS every `ms` until stopped; returns the peak. */
export function rssSampler(ms = 5) {
  let peak = treeRss();
  const t = setInterval(() => (peak = Math.max(peak, treeRss())), ms);
  t.unref();
  return { stop: () => (clearInterval(t), (peak = Math.max(peak, treeRss())), peak), get peak() { return peak; } };
}
