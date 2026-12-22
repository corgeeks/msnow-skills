#!/usr/bin/env bash
# Installs or upgrades the factory program from a GitHub Release (D-171, D-172).
#
#   bash install-factory.sh [--version X.Y.Z]
#
# Without --from (the bootstrap, also what `factory upgrade` runs): picks the newest published
# factory-vX.Y.Z release, or the one --version names, downloads that release's own
# install-factory.sh and SHA256SUMS, checks the hash and runs it with --from. So the installer
# that unpacks a release always comes from that release.
# Listing releases uses your GitHub login when there is one (GH_TOKEN, GITHUB_TOKEN or `gh auth login`), because GitHub
# allows few API requests an hour without one. No login is needed: the repository is public.
# With --from URL (that release's installer): downloads the payload from URL, checks it, extracts it to
# <data>/<version> (<data> is ${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory), points `current` at it
# and writes the shim <bin>/factory (<bin> is ${XDG_BIN_HOME:-$HOME/.local/bin}). Keeps the previous
# version, deletes older version directories. The shim exports FACTORY_DATA_DIR and FACTORY_BIN_DIR, so
# `factory upgrade` updates the install it was run from whatever XDG_* says at that time.
set -euo pipefail

API=${FACTORY_RELEASES_API:-https://api.github.com/repos/corgeeks/msnow-skills/releases}
DATA=${FACTORY_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory}
BIN=${FACTORY_BIN_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}
PAYLOAD=msnow-factory.tar.gz

die() { echo "install-factory.sh: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "$1 is required"; }
# Checks one file named in ./SHA256SUMS.
check() {
  local sum; sum=$(grep "  $1\$" SHA256SUMS) || die "SHA256SUMS has no entry for $1"
  if command -v sha256sum >/dev/null; then sha256sum -c --quiet - <<<"$sum"; else shasum -a 256 -c --quiet - <<<"$sum"; fi \
    || die "$1 does not match SHA256SUMS"
}

# The release list, into file $1. The token goes only to api.github.com, and on stdin, so it is never in a process list;
# one GitHub refuses (expired, or not authorized for the organization) falls back to the public request.
list_releases() {
  local token=''
  if [[ $API == https://api.github.com/* ]]; then
    token=${GH_TOKEN:-${GITHUB_TOKEN:-}}
    [[ -n $token ]] || token=$(gh auth token --hostname github.com 2>/dev/null) || token=''
  fi
  if [[ -n $token ]] && curl -fsSL -H @- "$API?per_page=100" -o "$1" 2>/dev/null <<<"Authorization: Bearer $token"; then return; fi
  curl -fsSL "$API?per_page=100" -o "$1"
}

version='' from=''
while (($#)); do
  case $1 in
    --version) version=${2:?--version needs X.Y.Z}; shift 2 ;;
    --from) from=${2:?--from needs a URL}; shift 2 ;;
    -h|--help) echo "usage: install-factory.sh [--version X.Y.Z]"; exit 0 ;;
    *) echo "install-factory.sh: unknown argument $1 (usage: install-factory.sh [--version X.Y.Z])" >&2; exit 64 ;;
  esac
done
[[ -z $version || $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version must be X.Y.Z, got $version"
need curl
need node

if [[ -z $from ]]; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  list_releases "$tmp/releases.json" || die "cannot list releases at $API (a 403 is GitHub's limit for requests without a login: run gh auth login, or set GH_TOKEN, and try again)"
  # Published (not draft, not prerelease) factory-vX.Y.Z releases, newest by semver; prints "<version> <asset dir URL>".
  pick=$(node -e '
    const fs = require("node:fs");
    const [file, want] = process.argv.slice(1);
    const num = (t) => t.slice("factory-v".length).split(".").map(Number);
    const rels = JSON.parse(fs.readFileSync(file, "utf8"))
      .filter((r) => !r.draft && !r.prerelease && /^factory-v\d+\.\d+\.\d+$/.test(r.tag_name) && (!want || r.tag_name === `factory-v${want}`))
      .sort((a, b) => { const x = num(a.tag_name), y = num(b.tag_name); return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]; });
    if (!rels.length) { console.error(want ? `no published release factory-v${want}` : "no published factory release"); process.exit(1); }
    const url = rels[0].assets.find((a) => a.name === "install-factory.sh")?.browser_download_url;
    if (!url) { console.error(`${rels[0].tag_name} has no install-factory.sh asset`); process.exit(1); }
    console.log(num(rels[0].tag_name).join("."), url.slice(0, url.lastIndexOf("/")));
  ' "$tmp/releases.json" "$version") || die "no release to install"
  read -r version from <<<"$pick"
  (cd "$tmp" && curl -fsSLO "$from/install-factory.sh" && curl -fsSLO "$from/SHA256SUMS") || die "cannot download the installer of factory-v$version"
  (cd "$tmp" && check install-factory.sh)
  bash "$tmp/install-factory.sh" --version "$version" --from "$from"
  exit
fi

[[ -n $version ]] || die "--from needs --version"
need tar
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 15) ? 0 : 1)' \
  || die "Node >= 24.15 is required, found $(node -v)"

dest=$DATA/$version
mkdir -p "$DATA"
stage=$(mktemp -d "$DATA/.install-XXXXXX"); trap 'rm -rf "$stage"' EXIT
(cd "$stage" && curl -fsSLO "$from/$PAYLOAD" && curl -fsSLO "$from/SHA256SUMS") || die "cannot download factory-v$version"
(cd "$stage" && check "$PAYLOAD")
mkdir "$stage/root"
tar -xzf "$stage/$PAYLOAD" -C "$stage/root"
# Always from the verified payload, also when <version>/ exists: that repairs a damaged or partial install.
# The old copy goes into the stage and is deleted with it; a running process with an open file keeps its inode.
if [[ -e $dest ]]; then mv "$dest" "$stage/old"; fi
mv "$stage/root" "$dest"

prev=$(readlink "$DATA/current" 2>/dev/null || true)
ln -sfn "$version" "$DATA/current"
# Keep the selected and the previous version; a same-version run (a no-op upgrade or a repair) prunes nothing,
# so the version an unrestarted daemon may still run from survives it.
if [[ $prev != "$version" ]]; then
  for d in "$DATA"/*; do
    n=${d##*/}
    # Only version directories this script made; anything else in <data> is the user's.
    if [[ ! -L $d && -d $d && $n =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $n != "$version" && $n != "$prev" ]]; then rm -rf "$d"; fi
  done
fi

mkdir -p "$BIN"
# Node resolves the symlinked main module, so a running daemon keeps its version directory until restarted.
# Paths go into the shim as single-quoted literals, so `$`, quotes or spaces in them are never expanded.
lit() { local s=${1//"'"/"'\\''"}; printf "'%s'" "$s"; }
printf '#!/bin/sh\nexport FACTORY_DATA_DIR=%s FACTORY_BIN_DIR=%s\nexec node %s/current/factory/src/cli/main.ts "$@"\n' \
  "$(lit "$DATA")" "$(lit "$BIN")" "$(lit "$DATA")" >"$BIN/factory.tmp"
chmod +x "$BIN/factory.tmp"
mv -f "$BIN/factory.tmp" "$BIN/factory"

echo "factory $version installed: $BIN/factory -> $dest"
[[ -n $prev && $prev != "$version" ]] && echo "was $prev: restart each repository's daemon to run $version"
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo "$BIN is not on PATH; add it, e.g.: echo 'export PATH=\"$BIN:\$PATH\"' >> ~/.profile" ;;
esac
