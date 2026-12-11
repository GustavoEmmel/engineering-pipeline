#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "${1:-}" in
  "") mode=update ;;
  --check) mode=check ;;
  *) echo "Usage: ./update-skills.sh [--check]" >&2; exit 2 ;;
esac
python3 scripts/skills.py "$mode"
if [ "$mode" = update ]; then
  python3 scripts/tlc_command.py
fi
