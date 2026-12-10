"""Hold a per-checkout advisory lock until the Node workflow exits."""
import fcntl
import os
from pathlib import Path
import subprocess
import sys

runtime, cli, *args = sys.argv[1:]
if args[:1] in (["start-development"], ["quality-gate"]):
    gitdir = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], text=True).strip()
    lock = open(Path(gitdir) / "engineering-pipeline.lock", "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit("Another pipeline operation is active in this checkout.")
    os.set_inheritable(lock.fileno(), True)
os.execvp(runtime, [runtime, cli, *args])
