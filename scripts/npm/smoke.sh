#!/usr/bin/env bash
# Pack the main package and this machine's engine package the way a release would, install the
# tarballs into an empty project and render an MP4 with the prebuilt engine. Needs
# engine-artifacts/engine-<target>/ (CI downloads them; locally, copy a permissive build there).
#   bash scripts/npm/smoke.sh <version>
set -euo pipefail
version="${1:?version}"
root="$(pwd)"
work="$(mktemp -d)"
trap 'git -C "$root" checkout -- package.json package-lock.json; rm -rf "$work"' EXIT

npm run -s build
node scripts/npm/release.mjs prepare "$version"
npm pack --pack-destination "$work" >/dev/null
for d in npm/*/; do npm pack "$d" --pack-destination "$work" >/dev/null; done
ls -la "$work"

# The main package must not carry an engine, and must list every platform package.
tar -tzf "$work"/reallygoodwork-optical-"$version".tgz | grep -q "\.node$" && { echo "main package contains a .node binary"; exit 1; }
node -e "const p=require('$root/package.json'); const o=Object.keys(p.optionalDependencies||{}); console.log('optionalDependencies:', o); if (o.length < (process.env.REQUIRE_ALL_ENGINES === '1' ? 4 : 1)) process.exit(1)"

cd "$work"
npm init -y >/dev/null
# install from tarballs only: point the optional dependencies at the packed files
node -e "
const fs=require('fs'); const p=require('./package.json');
const files=fs.readdirSync('.').filter(f=>f.endsWith('.tgz'));
p.dependencies={'@reallygoodwork/optical':'file:./'+files.find(f=>f.startsWith('reallygoodwork-optical-'+'$version'))};
p.overrides={}; for (const f of files) { const m=f.match(/^reallygoodwork-optical-engine-(.+)-$version\.tgz$/); if (m) p.overrides['@reallygoodwork/optical-engine-'+m[1]]='file:./'+f; }
fs.writeFileSync('package.json', JSON.stringify(p,null,2));"
npm install --no-audit --no-fund >/dev/null
ls node_modules/@reallygoodwork/
cp -r "$root/examples/brand" brand
cat > smoke.mjs <<'JS'
import { createNativeStudio, loadBrand, engineSource } from "@reallygoodwork/optical/native";
const studio = createNativeStudio({ brand: await loadBrand("brand/brand.json") });
const r = await studio.render({ template: "quote-card", props: { quote: "Installed from npm." } }, { format: "mp4" });
const png = await studio.render({ template: "title-card", props: { title: "Hello" } });
console.log({ engine: engineSource(), encoders: studio.backend.engine.encoders(), mp4: r.data.byteLength, png: png.data.byteLength });
if (!String(engineSource()).startsWith("@reallygoodwork/optical-engine-")) throw new Error("engine not loaded from its npm package");
if (r.data.byteLength < 1000 || png.data.byteLength < 1000) throw new Error("render failed");
JS
node smoke.mjs
