#!/usr/bin/env node
/**
 * Approve a staged release: every engine package first, then @reallygoodwork/optical, so the main
 * package's optional dependencies already exist when it becomes installable. Each approval asks
 * for 2FA. Run it on your own machine, logged in to npm as a maintainer (npm ≥ 11.21).
 *
 *   node scripts/npm/approve.mjs <version>             # approve
 *   node scripts/npm/approve.mjs <version> --dry-run   # show what would be approved
 *   node scripts/npm/approve.mjs <version> --reject    # reject them all instead
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [version, ...flags] = process.argv.slice(2);
if (!version) throw new Error("usage: approve.mjs <version> [--dry-run|--reject]");
const dry = flags.includes("--dry-run"), reject = flags.includes("--reject");
const root = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const targets = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));
const order = [...targets.map((t) => `${root.name}-engine-${t.name}`), root.name];

/** Stage id of name@version, from `npm stage list --json` (tolerant of its exact shape). */
function stageId(name) {
  const raw = execFileSync("npm", ["stage", "list", name, "--json"], { encoding: "utf8" });
  const found = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") {
      const ver = v.version ?? v.packageVersion ?? (typeof v.spec === "string" ? v.spec.split("@").pop() : undefined);
      const id = v.id ?? v.stageId ?? v.stage_id ?? v.uuid;
      if (ver === version && id) found.push(String(id));
      Object.values(v).forEach(walk);
    }
  };
  walk(JSON.parse(raw || "[]"));
  if (found.length !== 1) {
    console.error(`${name}@${version}: expected one staged entry, found ${found.length}. npm stage list says:\n${raw}`);
    process.exit(1);
  }
  return found[0];
}

const ids = order.map((name) => [name, stageId(name)]);
for (const [name, id] of ids) console.log(`${reject ? "reject" : "approve"} ${name}@${version}  (stage ${id})`);
if (dry) process.exit(0);
for (const [name, id] of ids) {
  execFileSync("npm", ["stage", reject ? "reject" : "approve", id], { stdio: "inherit" });
  console.log(`${reject ? "rejected" : "approved"} ${name}@${version}`);
}
