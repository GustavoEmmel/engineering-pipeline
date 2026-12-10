"""Hold a per-checkout advisory lock until the Node workflow exits."""
import fcntl
import os
from pathlib import Path
import subprocess
import sys

from claude_progress import attach_worker_output, WORKER_COMMANDS


runtime, cli, *args = sys.argv[1:]
worker = bool(args and args[0] in WORKER_COMMANDS)
try:
    if worker:
        attach_worker_output()
        gitdir = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], text=True).strip()
        lock = open(Path(gitdir) / "engineering-pipeline.lock", "a")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Another pipeline operation is active in this checkout.") from None
        os.set_inheritable(lock.fileno(), True)
    os.execvp(runtime, [runtime, cli, *args])
except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
    print(error, file=sys.stderr, flush=True)
    if worker:
        print("Pipeline exited with code 1", flush=True)
    sys.exit(1)
