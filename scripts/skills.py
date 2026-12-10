"""Resolve, verify and install only the three skills used by the pipeline."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".pipeline"
LOCK = ROOT / "skills.lock.json"


def git(directory, *args):
    return subprocess.check_output(["git", "-C", str(directory), *args], text=True).strip()


def resolve(source, revision, work, mirrors):
    key = (source["repo"], revision)
    if key not in mirrors:
        checkout = work / str(len(mirrors))
        url = "https://github.com/" + source["repo"] + ".git"
        subprocess.run(["git", "init", "-q", str(checkout)], check=True)
        git(checkout, "fetch", "-q", "--depth=1", "--filter=blob:none", url, revision)
        mirrors[key] = checkout
    checkout = mirrors[key]
    commit = git(checkout, "rev-parse", "FETCH_HEAD")
    path = source["path"]
    tree = git(checkout, "rev-parse", commit + (":" if path == "." else ":" + path))
    return checkout, {"commit": commit, "tree": tree}


def install(name, checkout, source, entry):
    dest = CACHE / "skills" / name / entry["tree"]
    if (dest / "SKILL.md").is_file():
        return
    git(checkout, "checkout", "-q", "--detach", entry["commit"], "--")
    src = checkout / source["path"]
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        staging = Path(temp) / "bundle"
        shutil.copytree(src, staging, symlinks=True, ignore=shutil.ignore_patterns(".git"))
        if any(p.is_symlink() for p in staging.rglob("*")):
            raise ValueError("Unexpected symlink in " + name)
        if not (staging / "SKILL.md").is_file():
            raise ValueError("Missing SKILL.md for " + name)
        staging.rename(dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("install", "check", "update"))
    mode = parser.parse_args().mode
    sources = json.loads((ROOT / "skills.sources.json").read_text())
    CACHE.mkdir(exist_ok=True)
    with (CACHE / "skills.lck").open("a") as guard, tempfile.TemporaryDirectory() as scratch:
        fcntl.flock(guard, fcntl.LOCK_EX)
        locked = json.loads(LOCK.read_text()) if LOCK.exists() else {}
        updated = {}
        mirrors = {}
        missing_bundle = False
        for name, source in sources.items():
            old = locked.get(name, {})
            if mode == "install":
                if (CACHE / "skills" / name / old["tree"] / "SKILL.md").is_file():
                    print(name, old["commit"][:12], "installed")
                    continue
                revision = old["commit"]
            else:
                revision = "refs/heads/" + source["branch"]
            checkout, latest = resolve(source, revision, Path(scratch), mirrors)
            if mode == "install" and latest != old:
                raise ValueError("Skill lock mismatch: " + name)
            changed = latest["tree"] != old.get("tree")
            missing = not (CACHE / "skills" / name / latest["tree"] / "SKILL.md").is_file()
            missing_bundle = missing_bundle or missing
            updated[name] = latest if changed else old
            print(name, old.get("tree", "(new)")[:12], "->", latest["tree"][:12],
                  "update available" if changed and mode == "check" else
                  "missing locally" if missing and mode == "check" else
                  "updated" if changed else "current", flush=True)
            if mode != "check":
                install(name, checkout, source, latest)
        if mode == "update" and updated != locked:
            with tempfile.NamedTemporaryFile(mode="w", dir=ROOT, delete=False) as f:
                json.dump(updated, f, indent=2)
                f.write("\n")
            os.replace(f.name, LOCK)
        if mode == "check" and (updated != locked or missing_bundle):
            raise SystemExit(10)


if __name__ == "__main__":
    main()
