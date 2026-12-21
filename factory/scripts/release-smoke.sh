#!/usr/bin/env bash
# Release smoke test (D-172): packs two versions, serves them as GitHub releases on localhost, installs the
# older one with the skill's install-factory.sh into a temp HOME (no checkout on the path; XDG paths with
# shell metacharacters), checks `factory --version`, `factory import --dry-run`, and that `factory daemon` in a
# scratch repo serves /api/health and the UI index, then `factory upgrade` to the newer one, a no-op upgrade
# that must keep the running daemon's version, a repair, and a pinned downgrade. Needs factory/ui/dist.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait; rm -rf "$work"; }
trap cleanup EXIT
fail() { echo "release-smoke: FAIL: $*" >&2; [[ -f $work/daemon.log ]] && cat "$work/daemon.log" >&2; exit 1; }
waitfor() { for _ in $(seq 150); do eval "$1" && return 0; sleep 0.2; done; fail "timed out: $1"; }

srv=$work/srv
for v in 0.0.1 0.0.2; do bash "$here/pack-release.sh" "$v" "$srv/download/factory-v$v"; done
node -e '
  const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
  const s = http.createServer((q, r) => fs.readFile(path.join(process.argv[1], new URL(q.url, "http://x").pathname), (e, b) => {
    r.writeHead(e ? 404 : 200); r.end(e ? undefined : b);
  }));
  s.listen(0, "127.0.0.1", () => console.log(s.address().port));
' "$srv" >"$work/srv.port" &
pids+=($!)
waitfor '[[ -s $work/srv.port ]]'
base=http://127.0.0.1:$(<"$work/srv.port")
# The release list: the given versions published, the others drafts, plus another component's release.
releases() {
  node -e '
    const [base, ...published] = process.argv.slice(1);
    const rel = (v) => ({ tag_name: `factory-v${v}`, draft: !published.includes(v), prerelease: false,
      assets: ["msnow-factory.tar.gz", "install-factory.sh", "SHA256SUMS"].map((name) => ({ name, browser_download_url: `${base}/download/factory-v${v}/${name}` })) });
    console.log(JSON.stringify([rel("0.0.2"), { tag_name: "other-v9.9.9", draft: false, prerelease: false, assets: [] }, rel("0.0.1")]));
  ' "$base" "$@" >"$srv/releases"
}

export HOME=$work/home FACTORY_RELEASES_API=$base/releases PATH="$work/home/.local/bin:$PATH"
unset XDG_DATA_HOME XDG_BIN_HOME XDG_CONFIG_HOME GIT_CONFIG_GLOBAL FACTORY_DATA_DIR FACTORY_BIN_DIR
mkdir -p "$HOME"
# A custom prefix given only for the install: `factory upgrade` must keep using it (the shim carries it).
# Spaces, `$` and a quote in it check that the shim never expands its paths.
xdg="$HOME/x \$d'q" bin="$HOME/b \$b'q"
data=$xdg/msnow-factory
export PATH="$bin:$PATH"

releases 0.0.1
XDG_DATA_HOME=$xdg XDG_BIN_HOME=$bin bash "$repo/skills/software-factory/scripts/install-factory.sh"
[[ $(command -v factory) == "$bin/factory" ]] || fail "factory on PATH is $(command -v factory)"
[[ $(factory --version) == 0.0.1 ]] || fail "factory --version printed $(factory --version), want 0.0.1"
# Loaded only when an omp session starts, which this test never does: check it is where omp.ts resolves it.
[[ -f $data/0.0.1/factory/src/daemon/safety-extension.ts ]] || fail "no safety-extension.ts next to omp.ts"

g() { git -c user.name=smoke -c user.email=smoke@localhost -c commit.gpgsign=false "$@"; }
git init -q --bare "$work/origin.git"
git init -q -b main "$work/repo"
cd "$work/repo"
mkdir .factory
echo '{ "defaultTestCmd": "true", "architectureDoc": null }' >.factory/config.json
printf 'main/\nlive/\nworktrees/\nsessions/\nartifacts/\n*.local.*\nfactory.db\n' >.factory/.gitignore
g add -A && g commit -qm init && g remote add origin "$work/origin.git" && g push -q origin main

if command -v yq >/dev/null && command -v jq >/dev/null; then
  factory import "$repo/factory/test/fixtures/prd/umbrella" --dry-run >"$work/import.txt" || fail "factory import: $(cat "$work/import.txt")"
  [[ -s $work/import.txt ]] || fail "factory import --dry-run printed nothing"
else
  echo "release-smoke: yq/jq missing, skipping factory import"
fi

XDG_STATE_HOME=$work/state factory daemon --port 0 >"$work/daemon.log" 2>&1 & # its own state dir, never $HOME/.local
pids+=($!)
waitfor 'grep -q "listening on" "$work/daemon.log"'
url=$(grep -o 'http://127.0.0.1:[0-9]*' "$work/daemon.log" | head -1)
health=$(curl -fsS "$url/api/health") || fail "GET /api/health"
[[ $health == *'"ok":true'* && $health == *'"repositories":[]'* && -f $work/state/corgeek.net/software-factory/factory.db ]] || fail "health: $health"
curl -fsS "$url/" | cmp -s - "$data/0.0.1/factory/ui/dist/index.html" || fail "GET / is not the installed ui/dist/index.html"

mkdir "$data/0.0.0" "$data/backup" # an older version (pruned) and a user's directory (kept)
releases 0.0.1 0.0.2
factory upgrade
[[ $(factory --version) == 0.0.2 ]] || fail "after upgrade factory --version printed $(factory --version), want 0.0.2"
[[ $(readlink "$data/current") == 0.0.2 && -d $data/0.0.1 ]] || fail "current is $(readlink "$data/current"), or 0.0.1 was not kept"
[[ ! -e $data/0.0.0 && -d $data/backup ]] || fail "pruning: 0.0.0 should be gone, backup kept: $(ls "$data")"
factory upgrade # the same version again: must not prune 0.0.1, which the running daemon still serves from
[[ -d $data/0.0.1 ]] || fail "a no-op upgrade pruned 0.0.1: $(ls "$data")"
curl -fsS "$url/" | cmp -s - "$data/0.0.1/factory/ui/dist/index.html" || fail "the 0.0.1 daemon lost its UI after a no-op upgrade"
# Repair: the bootstrap restores a damaged install of the same version from the verified payload.
rm "$data/0.0.2/factory/src/cli/main.ts" "$data/0.0.2/factory/ui/dist/index.html"
XDG_DATA_HOME=$xdg XDG_BIN_HOME=$bin bash "$repo/skills/software-factory/scripts/install-factory.sh" --version 0.0.2
[[ $(factory --version) == 0.0.2 && -f $data/0.0.2/factory/ui/dist/index.html && -d $data/0.0.1 ]] \
  || fail "repair of 0.0.2 left $(factory --version), $(ls "$data/0.0.2/factory/ui/dist")"
factory upgrade --version 0.0.1
[[ $(factory --version) == 0.0.1 ]] || fail "upgrade --version 0.0.1 left $(factory --version)"
[[ ! -e $HOME/.local ]] || fail "upgrade wrote to the default prefix $HOME/.local"
echo "release-smoke: ok"
