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
QUESTION_PREFIX = "Repair question · "


LAUNCHERS = {
    "engineering-pipeline",
    str(Path.home() / LAUNCHER_PATH),
    *(f"{home}/{LAUNCHER_PATH}" for home in ("$HOME", "${HOME}", "~")),
}
WORKER_COMMANDS = {"start-development", "quality-gate"}


def invocation(command):
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        args = list(lexer)
    except ValueError:
        return []
    if args[:1] == ["cd"]:
        separator = 3 if args[1:2] == ["--"] else 2
        if args[separator:separator + 1] != ["&&"]:
            return []
        args = args[separator + 1:]
    return args[1:] if args and args[0] in LAUNCHERS else []


def launches_worker(command):
    # Eagerly attach while setup commands run. Quoted separators are ordinary arguments.
    lexer = shlex.shlex(command, posix=False, punctuation_chars=True)
    lexer.whitespace_split = True
    try:
        tokens = list(lexer)
        for i, token in enumerate(tokens[:-1]):
            if i and tokens[i - 1] not in ("&&", "||", ";"):
                continue
            argv = shlex.split(token + " " + tokens[i + 1])
            if len(argv) == 2 and argv[0] in LAUNCHERS and argv[1] in WORKER_COMMANDS:
                return True
    except ValueError:
        pass
    return False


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


def repair_question(lines):
    # Only a successful CLI completion can hand a decision back to the chat.
    lines = [line for line in lines if line.strip()]
    if lines[-1:] == ["[exited with code 0]"]:
        lines = lines[:-1]
    if len(lines) >= 2 and lines[-1] == "Pipeline exited with code 0":
        marker = lines[-2]
        if marker.startswith(QUESTION_PREFIX) and marker.endswith("?"):
            return marker[len(QUESTION_PREFIX):]
    return None


def ask_in_chat(question):
    return ("Show the current findings and choices in this checkpoint reply. "
            "Ask this question verbatim in the main chat, then wait for the user's selection: " + question)


def asked_question(message, question):
    # Claude may append the available IDs before the final question mark.
    stem = re.escape(question[:-1])
    return re.search(stem + r"(?:\s*[:,—–-][^.!?]*)?\s*\?", " ".join(message.split()), re.IGNORECASE)


def task_log(raw_path, session):
    if not isinstance(raw_path, str):
        return None
    log = Path(raw_path)
    if (not log.is_absolute() or ".." in log.parts or log.parts[-3:-1] != (session, "tasks")
            or not re.fullmatch(r"[A-Za-z0-9_-]+\.output", log.name)):
        return None
    return log


def attach(session, log, *, from_launch=False):
    with session_file(session) as path:
        state = load(path)
        if state and state.get("log") and Path(state["log"]).resolve() == log.resolve():
            return
        if state and not state.get("ended"):
            raise ValueError("A different pipeline task is still attached to this chat.")
        if not from_launch and (not log.is_file() or log.is_symlink() or log.stat().st_uid != os.getuid()):
            raise ValueError("The task output file is unavailable. Check the path returned by Bash and retry.")
        save(path, {"id": log.stem, "log": str(log), "offset": 0})


def attach_worker_output():
    # Claude passes its session to Bash. Its actual stdout identifies the native task
    # even when shell wrappers hide the launcher from the PostToolUse hook.
    try:
        session = str(uuid.UUID(os.environ.get("CLAUDE_CODE_SESSION_ID", "")))
    except ValueError:
        return
    for fd in (1, 2):
        try:
            if sys.platform == "darwin":
                raw = fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024)).split(b"\0", 1)[0]
                filename = os.fsdecode(raw)
            else:
                filename = os.readlink(f"/proc/self/fd/{fd}")
            log = task_log(filename, session)
            if log and os.path.samestat(os.fstat(fd), log.stat()):
                attach(session, log)
                return
        except OSError:
            continue


def follow(session, raw_path=None):
    if raw_path is not None:
        log = task_log(raw_path, session)
        if log is None:
            raise ValueError("Use the exact Bash task output path from this Claude session.")
        attach(session, log)
    deadline = time.monotonic() + 8
    while True:
        with session_file(session) as path:
            state = load(path)
            if state is None:
                return "No task attached. Repeat claude-progress with the same session ID and the output path returned by the launch."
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
                footer = [state.pop("question_line", ""), *lines]
                if ended:
                    question = repair_question(footer)
                    if question:
                        state["question"] = question
                elif lines and lines[-1].startswith(QUESTION_PREFIX):
                    state["question_line"] = lines[-1]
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
    instruction = f"Continue this turn with one foreground Bash call: {command}"
    following = args == follow_args or (
        len(args) == 3 and args[:2] == follow_args and task_log(args[2], session) is not None
    )

    if kind == "PostToolUse":
        response = event.get("tool_response", {})
        if not isinstance(response, dict):
            return {}
        if following:
            output = response.get("stdout", "").splitlines()
            if not output or output[-1] not in (RUNNING, ENDED):
                return {}
            # Both slash commands can have their hooks active in one interactive session.
            tool_id = event.get("tool_use_id")
            with session_file(session) as path:
                state = load(path) or {}
                question = state.get("question")
                if tool_id and state:
                    recent = state.get("reported", [])
                    if tool_id in recent:
                        return {}
                    state["reported"] = [*recent[-7:], tool_id]
                    save(path, state)
            visible = "\n".join(line for line in output[:-1] if line.strip())
            guidance = instruction
            if output[-1] == ENDED:
                guidance = ("Report the saved checkpoint and its next step in this chat. If the checkpoint or its "
                            "details are missing from the output, read engineering-pipeline status for this feature. "
                            "At needs-human ask only for the specific missing evidence, clarification or decision. "
                            "Findings in a blocked report are informational. Offer a choice of repairs only at "
                            "await-fixes for quality or await-dev-fixes for development, using the current proposal.")
                if question:
                    guidance = ask_in_chat(question)
            elif visible:
                guidance = ("Tell the user what the worker is doing in this chat before the next progress check. "
                            "Surface issues promptly and skip repeated heartbeats. " + instruction)
            result = {"hookSpecificOutput": {
                "hookEventName": kind,
                "additionalContext": guidance,
            }}
            if visible:
                result["systemMessage"] = "Engineering Pipeline\n" + visible
            return result
        task_id = response.get("backgroundTaskId")
        if args[:1] == ["quality-gate"] and not task_id:
            question = repair_question(response.get("stdout", "").splitlines())
            if question:
                with session_file(session) as path:
                    state = load(path) or {"ended": True}
                    state["question"] = question
                    save(path, state)
                return {"hookSpecificOutput": {"hookEventName": kind, "additionalContext": ask_in_chat(question)}}
        log = task_log(response.get("backgroundOutputPath"), session)
        if log is None or log.stem != task_id or not launches_worker(tool_input.get("command", "")):
            return {}
        attach(session, log, from_launch=True)
        return {"hookSpecificOutput": {"hookEventName": kind, "additionalContext": instruction}}

    with session_file(session) as path:
        state = load(path)
        if state and kind in ("Stop", "UserPromptSubmit") and state.get("question"):
            # Consume once. A new user turn supersedes this handoff, and a correction
            # should never keep an idle chat alive or launch a repair.
            question = state.pop("question")
            save(path, state)
            if kind == "Stop" and not asked_question(event.get("last_assistant_message") or "", question):
                return {"decision": "block", "reason": ask_in_chat(question), "systemMessage": question}
        if state is None or state.get("ended"):
            return {}
        if kind == "PreToolUse":
            if following and (len(args) == 2 or args[2] == state["log"]) and not tool_input.get("run_in_background"):
                if tool_input.get("command", "").strip() in (command, command + " " + shlex.quote(state["log"])):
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
        if len(sys.argv) not in (3, 4):
            sys.exit("Usage: claude-progress SESSION_ID [BASH_OUTPUT_PATH]")
        try:
            print(follow(str(uuid.UUID(sys.argv[2])), *sys.argv[3:]))
        except ValueError as error:
            sys.exit(str(error))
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
