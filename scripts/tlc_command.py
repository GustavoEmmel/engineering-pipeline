"""Expose the pinned development pipeline as Claude Code's /tlc-spec-driven command."""
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".pipeline"
NAME = "tlc-spec-driven"


def render():
    # Claude discovers each command by its skill file. Give this one its own name
    # while sharing every instruction and progress hook with /start-development.
    source = (ROOT / "skills/start-development/SKILL.md").read_text()
    header = "---\nname: start-development\n"
    if not source.startswith(header):
        raise ValueError("Missing start-development skill name in frontmatter.")
    tree = json.loads((ROOT / "skills.lock.json").read_text())[NAME]["tree"]
    bundle = CACHE / "skills" / NAME / tree
    command = CACHE / "commands" / NAME
    command.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=command.parent) as tmp:
        staging = Path(tmp)
        for asset in bundle.iterdir():
            if asset.name != "SKILL.md":
                (staging / asset.name).symlink_to(asset, target_is_directory=asset.is_dir())
                (staging / asset.name).replace(command / asset.name)
        for link in command.iterdir():
            if link.is_symlink() and not (bundle / link.name).exists():
                link.unlink()
        entry = staging / "SKILL.md"
        entry.write_text(f"---\nname: {NAME}\n" + source[len(header):])
        entry.replace(command / entry.name)
    return command


def install(command, skills_dir):
    skills_dir.mkdir(parents=True, exist_ok=True)
    dest = skills_dir / NAME
    if dest.is_symlink() and dest.resolve() == command:
        return
    backup = None
    if os.path.lexists(dest):
        backups = skills_dir.parent / "engineering-pipeline-backups"
        backups.mkdir(mode=0o700, exist_ok=True)
        backup = Path(tempfile.mkdtemp(prefix=NAME + "-", dir=backups)) / NAME
        dest.rename(backup)
        print("Previous Claude TLC skill saved at", backup, flush=True)
    try:
        dest.symlink_to(command, target_is_directory=True)
    except OSError:
        if backup is not None and not os.path.lexists(dest):
            backup.rename(dest)
        raise


if __name__ == "__main__":
    with (CACHE / "skills.lck").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        command = render()
        if len(sys.argv) == 2:
            install(command, Path(sys.argv[1]))
