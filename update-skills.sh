#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "${1:-}" in
  "") mode=update ;;
  --check) mode=check ;;
  *) echo "Usage: ./update-skills.sh [--check]" >&2; exit 2 ;;
esac
exec python3 scripts/skills.py "$mode"
