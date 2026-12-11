#!/bin/sh
set -eu
cd "$(dirname "$0")"
root=$(pwd -P)
for dep in git python3; do
  command -v "$dep" >/dev/null || { echo "Install $dep (on macOS: xcode-select --install), then rerun." >&2; exit 1; }
done
if ! command -v npm >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then
  command -v brew >/dev/null || { echo "Install Node.js 22+ and npm, then rerun ./install.sh." >&2; exit 1; }
  brew install node@22
  PATH="$(brew --prefix node@22)/bin:$PATH"
  export PATH
fi
# A launcher may be called from a GUI without the terminal's Node installation in PATH.
node_path=$(command -v node)
bin_dir="$HOME/.local/bin"
skills_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
for name in start-development quality-gate; do
  path="$skills_dir/$name"
  if [ -e "$path" ] || [ -L "$path" ]; then
    [ -L "$path" ] && [ "$(readlink "$path")" = "$root/skills/$name" ] || { echo "Existing skill at $path; installation stopped." >&2; exit 1; }
  fi
done
launcher="$bin_dir/engineering-pipeline"
if [ -e "$launcher" ] || [ -L "$launcher" ]; then
  [ -L "$launcher" ] && [ "$(readlink "$launcher")" = "$root/bin/engineering-pipeline" ] || { echo "Existing launcher at $launcher; installation stopped." >&2; exit 1; }
fi
npm ci --include=dev --no-fund --no-audit
npm run build
python3 scripts/skills.py install
mkdir -p "$root/.pipeline" "$skills_dir" "$bin_dir"
ln -sfn "$node_path" "$root/.pipeline/node"
for name in start-development quality-gate; do
  [ -L "$skills_dir/$name" ] || ln -s "$root/skills/$name" "$skills_dir/$name"
done
[ -L "$launcher" ] || ln -s "$root/bin/engineering-pipeline" "$launcher"
python3 scripts/tlc_command.py "$skills_dir"
"$launcher" doctor
