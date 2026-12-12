#!/usr/bin/env bash
# Builds a release's assets in OUTDIR (D-171): msnow-factory.tar.gz, install-factory.sh and SHA256SUMS.
# The tarball keeps repository paths and stamps VERSION into factory/package.json. Needs factory/ui/dist.
set -euo pipefail
version=${1:?usage: pack-release.sh VERSION OUTDIR}
out=${2:?usage: pack-release.sh VERSION OUTDIR}
repo=$(cd "$(dirname "$0")/../.." && pwd)
[[ -f $repo/factory/ui/dist/index.html ]] || { echo "pack-release.sh: no factory/ui/dist; run npm run build:ui --prefix factory" >&2; exit 1; }

stage=$(mktemp -d); trap 'rm -rf "$stage"' EXIT
(cd "$repo" && tar -cf - --exclude='*.test.ts' LICENSE.md factory/package.json factory/src factory/ui/dist \
  skills/prd/scripts/lib/yq-compat.sh skills/software-factory/scripts/install-factory.sh) | tar -xf - -C "$stage"
node -e '
  const fs = require("node:fs");
  const [file, version] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), version }, null, 2) + "\n");
' "$stage/factory/package.json" "$version"

mkdir -p "$out"
tar -czf "$out/msnow-factory.tar.gz" -C "$stage" .
cp "$repo/skills/software-factory/scripts/install-factory.sh" "$out/"
(cd "$out" && sha256sum msnow-factory.tar.gz install-factory.sh >SHA256SUMS)
