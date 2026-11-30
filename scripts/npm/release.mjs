#!/usr/bin/env node
/**
 * npm release for Optical: the main package plus one optional package per platform holding the
 * prebuilt engine (OpenH264 only, no GPL code). npm installs only the package matching the
 * machine (os / cpu / libc fields), and src/native loads it.
 *
 *   node scripts/npm/release.mjs prepare <version>          # stage npm/<target>/ and set versions
 *   node scripts/npm/release.mjs publish <version> [dist-tag]
 *
 * publish STAGES the packages (`npm stage publish`): they're uploaded but not installable until a
 * maintainer approves each with 2FA (scripts/npm/approve.mjs). NPM_PUBLISH_MODE=direct publishes
 * immediately instead.
 *
 * Engines are read from engine-artifacts/engine-<target>/{optical-engine.node,THIRD_PARTY_LICENSES.md}.
 * REQUIRE_ALL_ENGINES=1 (set in CI) fails when a target is missing. Publishing uses npm trusted
 * publishing (OIDC) in GitHub Actions; NODE_AUTH_TOKEN works too (first publish).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [cmd, version, tag = "latest"] = process.argv.slice(2);
if (!cmd || !version) throw new Error("usage: release.mjs prepare|publish <version> [dist-tag]");
const targets = JSON.parse(readFileSync("scripts/npm/targets.json", "utf8"));
const root = JSON.parse(readFileSync("package.json", "utf8"));
const pkgName = (t) => `${root.name}-engine-${t.name}`;
const staged = (t) => join("npm", t.name);

if (cmd === "prepare") {
  const present = [];
  for (const t of targets) {
    const art = join("engine-artifacts", `engine-${t.name}`);
    if (!existsSync(join(art, "optical-engine.node"))) {
      if (process.env.REQUIRE_ALL_ENGINES === "1") throw new Error(`missing prebuilt engine for ${t.name} in ${art}`);
      console.warn(`skipping ${t.name}: no engine in ${art}`);
      continue;
    }
    const dir = staged(t);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(art, "optical-engine.node"), join(dir, "optical-engine.node"));
    if (existsSync(join(art, "THIRD_PARTY_LICENSES.md"))) copyFileSync(join(art, "THIRD_PARTY_LICENSES.md"), join(dir, "THIRD_PARTY_LICENSES.md"));
    copyFileSync("LICENSE", join(dir, "LICENSE"));
    writeFileSync(join(dir, "README.md"), `# ${pkgName(t)}\n\nPrebuilt native engine for [${root.name}](https://www.npmjs.com/package/${root.name}) on ${t.os} ${t.cpu}${t.libc ? ` (${t.libc})` : ""}. Installed automatically as an optional dependency; don't depend on it directly.\n\nBuilt without x264: H.264 is encoded with OpenH264 (BSD-2-Clause). See THIRD_PARTY_LICENSES.md.\n`);
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: pkgName(t),
      version,
      description: `Prebuilt Optical native engine (${t.name})`,
      license: "MIT",
      repository: root.repository,
      homepage: root.homepage,
      os: [t.os],
      cpu: [t.cpu],
      ...(t.libc ? { libc: [t.libc] } : {}),
      main: "optical-engine.node",
      files: ["optical-engine.node", "THIRD_PARTY_LICENSES.md", "LICENSE", "README.md"],
      publishConfig: { access: "public" },
    }, null, 2) + "\n");
    present.push(t);
  }
  // Main package: release version, and the engines as exact-version optional dependencies.
  execFileSync("npm", ["version", version, "--no-git-tag-version", "--allow-same-version"], { stdio: "inherit" });
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  pkg.optionalDependencies = { ...(pkg.optionalDependencies ?? {}) };
  for (const t of present) pkg.optionalDependencies[pkgName(t)] = version;
  writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  console.log(`prepared ${version}: ${present.map((t) => t.name).join(", ") || "no engines"}`);
} else if (cmd === "publish") {
  const stage = process.env.NPM_PUBLISH_MODE !== "direct";
  const provenance = process.env.GITHUB_ACTIONS === "true" ? ["--provenance"] : [];
  const published = (name) => {
    try {
      execFileSync("npm", ["view", `${name}@${version}`, "version"], { stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };
  const publish = (dir, name) => {
    if (published(name)) return console.log(`${name}@${version} already published, skipping`);
    const args = [...(stage ? ["stage", "publish"] : ["publish"]), "--access", "public", "--tag", tag, ...provenance];
    try {
      execFileSync("npm", args, { cwd: dir, stdio: ["ignore", "inherit", "pipe"] });
      console.log(`${stage ? "staged" : "published"} ${name}@${version}`);
    } catch (e) {
      const err = String(e.stderr ?? e.message);
      // a rerun after a successful stage: the version is already waiting for approval
      if (stage && /already (exists|staged)|cannot (publish|stage).*(exist|staged)|EPUBLISHCONFLICT|E409/i.test(err)) return console.log(`${name}@${version} already staged, skipping`);
      process.stderr.write(err);
      throw e;
    }
  };
  // Engines first: the main package's optional dependencies must resolve the moment it's live.
  for (const t of targets) if (existsSync(join(staged(t), "package.json"))) publish(staged(t), pkgName(t));
  publish(".", root.name);
  if (stage) console.log(`\nStaged ${version}. Approve with 2FA: node scripts/npm/approve.mjs ${version}  (or on npmjs.com)`);
} else {
  throw new Error(`unknown command ${cmd}`);
}
