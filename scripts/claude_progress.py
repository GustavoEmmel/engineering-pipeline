"""Relay the currently attached Claude Code Bash task in short progress checks."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
import time
import uuid


LAUNCHER = '"$HOME/.local/bin/engineering-pipeline"'
LAUNCHER_PATH = ".local/bin/engineering-pipeline"
RUNNING = "Pipeline progress · running"
ENDED = "Pipeline progress · ended"
EXIT_LINE = re.compile(r"Pipeline exited with code \d+|\[exited with code -?\d+\]")
CONTROL_CHARACTERS = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
CHUNK_SIZE = 8192


def invocation(command):
    try:
        args = shlex.split(command)
    except ValueError:
        return []
    launchers = {
        "engineering-pipeline",
        str(Path.home() / LAUNCHER_PATH),
        *(f"{home}/{LAUNCHER_PATH}" for home in ("$HOME", "${HOME}", "~")),
    }
    return args[1:] if args and args[0] in launchers else []


@contextmanager
def session_file(session):
    folder = Path(tempfile.gettempdir()) / f"engineering-pipeline-claude-{os.getuid()}"
    folder.mkdir(mode=0o700, exist_ok=True)
    if folder.is_symlink() or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
        raise RuntimeError("The Claude progress directory must be private to the local user.")
    path = folder / f"{session}.json"
    with path.with_suffix(".lock").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        yield path


def load(path):
    return json.loads(path.read_text()) if path.exists() else None


def save(path, state):
    staging = path.with_suffix(".tmp")
    staging.write_text(json.dumps(state))
    staging.replace(path)


def follow(session):
    deadline = time.monotonic() + 8
    while True:
        with session_file(session) as path:
            state = load(path)
            if state is None:
                return "No Claude Code progress task is attached. Use the Bash task's output file if the skill hooks are unavailable."
            if state.get("ended"):
                return ENDED
            try:
                with Path(state["log"]).open("rb") as stream:
                    stream.seek(state["offset"])
                    chunk = stream.read(CHUNK_SIZE)
            except FileNotFoundError:
                chunk = b""
            complete = chunk[:chunk.rfind(b"\n") + 1]
            at_stopped_end = state.get("stopped") and len(chunk) < CHUNK_SIZE
            if at_stopped_end or len(chunk) == CHUNK_SIZE and not complete:
                complete = chunk
            if complete or at_stopped_end:
                lines = [CONTROL_CHARACTERS.sub("", line) for line in complete.decode(errors="replace").splitlines()]
                exited = any(EXIT_LINE.fullmatch(line) for line in lines)
                ended = bool(exited or at_stopped_end)
                state["offset"] += len(complete)
                state["ended"] = ended
                save(path, state)
                if at_stopped_end and not exited:
                    lines.append("Claude Code's background task ended. Read the pipeline status before continuing.")
                return "\n".join([*lines, ENDED if ended else RUNNING])
        if time.monotonic() >= deadline:
            return RUNNING
        time.sleep(0.25)


def hook(event, session):
    kind = event["hook_event_name"]
    tool_input = event.get("tool_input", {})
    args = invocation(tool_input.get("command", ""))
    follow_args = ["claude-progress", session]
    command = f"{LAUNCHER} claude-progress {session}"
    instruction = f"Follow the attached pipeline with one foreground Bash call: {command}"

    if kind == "PostToolUse":
        response = event.get("tool_response", {})
        if not isinstance(response, dict):
            return {}
        if args == follow_args:
            output = response.get("stdout", "").splitlines()
            if not output or output[-1] not in (RUNNING, ENDED):
                return {}
            # Both slash commands can have their hooks active in one interactive session.
            tool_id = event.get("tool_use_id")
            if tool_id:
                with session_file(session) as path:
                    state = load(path)
                    if state is not None:
                        recent = state.get("reported", [])
                        if tool_id in recent:
                            return {}
                        state["reported"] = [*recent[-7:], tool_id]
                        save(path, state)
            result = {"hookSpecificOutput": {
                "hookEventName": kind,
                "additionalContext": instruction if output[-1] == RUNNING else
                    "The pipeline invocation ended. Read the checkpoint in the output and request any required approval from the user.",
            }}
            visible = "\n".join(line[:460] for line in output[:-1] if line.strip())[:3000]
            if visible:
                result["systemMessage"] = "Engineering Pipeline\n" + visible
            return result
        task_id = response.get("backgroundTaskId")
        raw_path = response.get("backgroundOutputPath")
        if args[:1] not in (["start-development"], ["quality-gate"]) or not task_id or not raw_path:
            return {}
        log = Path(raw_path)
        if log.parts[-3:] != (session, "tasks", f"{task_id}.output") or not log.is_absolute():
            return {}
        with session_file(session) as path:
            state = load(path)
            if state is None or state["id"] != task_id:
                save(path, {"id": task_id, "log": str(log), "offset": 0})
        return {"hookSpecificOutput": {"hookEventName": kind, "additionalContext": instruction}}

    with session_file(session) as path:
        state = load(path)
        if state is None or state.get("ended"):
            return {}
        if kind == "PreToolUse":
            if args == follow_args and not tool_input.get("run_in_background"):
                if tool_input.get("command", "").strip() == command:
                    return {"hookSpecificOutput": {
                        "hookEventName": kind,
                        "permissionDecision": "allow",
                    }}
                return {}
            return {"hookSpecificOutput": {
                "hookEventName": kind,
                "permissionDecision": "deny",
                "permissionDecisionReason": instruction,
            }}
        if kind == "Stop":
            tasks = event.get("background_tasks")
            if isinstance(tasks, list) and not any(task.get("id") == state["id"] for task in tasks):
                state["stopped"] = True
                save(path, state)
            return {"decision": "block", "reason": instruction + " Read its final checkpoint before ending the turn."}
    return {}


def main():
    if sys.argv[1] == "claude-progress":
        print(follow(str(uuid.UUID(sys.argv[2]))))
    else:
        event = json.load(sys.stdin)
        try:
            session = str(uuid.UUID(event["session_id"]))
        except (KeyError, TypeError, ValueError):
            return
        result = hook(event, session)
        if result:
            print(json.dumps(result))


if __name__ == "__main__":
    main()
