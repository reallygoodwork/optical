#!/usr/bin/env node
/**
 * THIRD_PARTY_LICENSES.md for a prebuilt engine: every crate compiled into it (from cargo's
 * resolve for the same features), with each distinct licence text once. Run after the build so
 * crate sources are in the local registry.
 *   node scripts/npm/notices.mjs <out.md> [--target <rust-triple>]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [out, , target] = process.argv.slice(2);
const args = ["metadata", "--format-version", "1", "--manifest-path", "engine/Cargo.toml", "--no-default-features"];
if (target) args.push("--filter-platform", target);
const meta = JSON.parse(execFileSync("cargo", args, { maxBuffer: 64 << 20 }).toString());
const inBuild = new Set(meta.resolve.nodes.map((n) => n.id));
const pkgs = meta.packages.filter((p) => inBuild.has(p.id) && p.name !== "optical-engine").sort((a, b) => a.name.localeCompare(b.name));

const texts = new Map(); // hash → { text, crates[] }
const rows = [];
for (const p of pkgs) {
  const dir = dirname(p.manifest_path);
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f));
  // OpenH264's own licence lives in its vendored upstream tree
  if (p.name === "openh264-sys2" && existsSync(join(dir, "upstream", "LICENSE"))) files.push("upstream/LICENSE");
  const refs = [];
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8").trim();
    const h = createHash("sha1").update(text).digest("hex").slice(0, 8);
    if (!texts.has(h)) texts.set(h, { text, crates: [] });
    texts.get(h).crates.push(`${p.name} ${p.version}`);
    refs.push(`[${h}](#${h})`);
  }
  rows.push(`| ${p.name} | ${p.version} | ${p.license ?? p.license_file ?? "?"} | ${refs.join(" ") || "—"} |`);
}

const md = [
  "# Third-party licences",
  "",
  "This binary is the Optical native engine built without x264 (`--no-default-features`). It encodes",
  "H.264 with OpenH264 (Cisco Systems, BSD-2-Clause). Every crate compiled into it is listed below,",
  "followed by the licence texts they ship.",
  "",
  "| Crate | Version | Licence | Text |",
  "|---|---|---|---|",
  ...rows,
  "",
  ...[...texts.entries()].flatMap(([h, { text, crates }]) => [`## ${h}`, "", `Used by: ${crates.join(", ")}`, "", "```", text, "```", ""]),
].join("\n");
writeFileSync(out, md);
console.log(`${out}: ${pkgs.length} crates, ${texts.size} distinct licence texts`);
