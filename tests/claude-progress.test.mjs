import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = new URL("../bin/engineering-pipeline", import.meta.url);

function chatFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pipeline-chat-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = "dd9f3dac-247e-46ec-845b-2b55b11514e3";
  const taskDir = join(root, session, "tasks");
  mkdirSync(taskDir, { recursive: true });
  const taskId = "test-task";
  const log = join(taskDir, `${taskId}.output`);
  const worker = `"$HOME/.local/bin/engineering-pipeline" quality-gate example`;
  const follow = `"$HOME/.local/bin/engineering-pipeline" claude-progress ${session}`;
  const env = { ...process.env, TMPDIR: root };

  function invoke(args, input = "") {
    const result = spawnSync(fileURLToPath(launcher), args, { cwd: root, env, input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  function hook(kind, fields) {
    return JSON.parse(invoke(["claude-hook"], JSON.stringify({
      hook_event_name: kind,
      session_id: session,
      cwd: root,
      ...fields,
    })) || "{}");
  }

  return { root, env, session, taskDir, taskId, log, worker, follow, invoke, hook };
}

test("Claude receives incremental progress and keeps the turn open until the pipeline exits", (t) => {
  const { session, taskId, log, worker, follow, invoke, hook } = chatFixture(t);
  writeFileSync(log, "Starting branch-breaker\n[gpt-6.2-astra] Checking the accepted scope\n");
  hook("PostToolUse", {
    tool_name: "Bash",
    tool_input: { command: worker },
    tool_response: { backgroundTaskId: taskId, backgroundOutputPath: log },
  });
  const rejected = hook("PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: `while sleep 12; do grep 'Pipeline exited' '${log}'; done` },
  });
  assert.equal(rejected.hookSpecificOutput.permissionDecision, "deny");
  assert.match(rejected.hookSpecificOutput.permissionDecisionReason, /claude-progress/);
  assert.equal(hook("PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: follow },
  }).hookSpecificOutput.permissionDecision, "allow");

  const chunk = invoke(["claude-progress", session]);
  assert.match(chunk, /Checking the accepted scope/);
  assert.match(chunk, /Pipeline progress · running/);
  const followResult = {
    tool_name: "Bash",
    tool_use_id: "first-progress-call",
    tool_input: { command: follow },
    tool_response: { stdout: chunk },
  };
  const notice = hook("PostToolUse", followResult);
  assert.match(notice.systemMessage, /Checking the accepted scope/);
  assert.deepEqual(hook("PostToolUse", followResult), {}, "two active skills must not duplicate a notice");
  assert.equal(hook("Stop", { background_tasks: [{ id: taskId }] }).decision, "block");

  appendFileSync(log, "[gpt-6.2-astra] Tests passed\nawait-final · example\nPipeline exited with code 0\n");
  const final = invoke(["claude-progress", session]);
  assert.match(final, /Tests passed/);
  assert.match(final, /await-final/);
  assert.doesNotMatch(final, /Checking the accepted scope/);
  assert.match(final, /Pipeline progress · ended/);
  const finalResult = { ...followResult, tool_use_id: "last-progress-call", tool_response: { stdout: final } };
  assert.match(hook("PostToolUse", finalResult).systemMessage, /await-final/);
  assert.deepEqual(hook("PostToolUse", finalResult), {});
  assert.deepEqual(hook("Stop", { background_tasks: [] }), {});
  assert.deepEqual(hook("PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: `git status ${join(homedir(), "example")}` },
  }), {});
});

test("a Desktop revision launched after cd follows the new task through its own approval", (t) => {
  const { session, taskDir, taskId, log, worker, follow, invoke, hook } = chatFixture(t);
  function launch(command, id, path) {
    return hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command, run_in_background: true },
      tool_response: { backgroundTaskId: id, backgroundOutputPath: path },
    });
  }

  writeFileSync(log, "await-tasks · example\nPipeline exited with code 0\n");
  launch(worker, taskId, log);
  assert.match(invoke(["claude-progress", session]), /progress · ended/);
  const next = join(taskDir, "revision.output");
  writeFileSync(next, "Starting plan · Fable\n");
  const cmd = `cd "/tmp/repo with spaces" && "$HOME/.local/bin/engineering-pipeline" start-development example --note 'Use light stack; skip make local-down && make local'`;
  launch(cmd, "revision", next);
  const first = invoke(["claude-progress", session]);
  assert.match(first, /Starting plan · Fable[\s\S]*progress · running/);
  const notice = hook("PostToolUse", { tool_name: "Bash", tool_input: { command: follow }, tool_response: { stdout: first } });
  assert.match(notice.hookSpecificOutput.additionalContext, /in this chat/);
  assert.equal(hook("Stop", { background_tasks: [{ id: "revision" }] }).decision, "block");
  appendFileSync(next, "await-plan · example\nPipeline exited with code 0\n");
  assert.match(invoke(["claude-progress", session]), /await-plan · example[\s\S]*progress · ended/);
  assert.deepEqual(hook("Stop", { background_tasks: [] }), {});
});

test("the first foreground check can bind the exact Bash output even when the launch hook was missed", (t) => {
  const { session, taskDir, taskId, log, worker, invoke, hook } = chatFixture(t);
  writeFileSync(log, "Pipeline exited with code 0\n");
  hook("PostToolUse", {
    tool_input: { command: worker },
    tool_response: { backgroundTaskId: taskId, backgroundOutputPath: log },
  });
  invoke(["claude-progress", session]);
  const next = join(taskDir, "fix.output");
  writeFileSync(next, "Starting verification\n");
  assert.match(invoke(["claude-progress", session, next]), /Starting verification[\s\S]*progress · running/);
  assert.equal(hook("Stop", { background_tasks: [{ id: "fix" }] }).decision, "block");
  appendFileSync(next, "needs-human · example\nPipeline exited with code 2\n");
  assert.match(invoke(["claude-progress", session, next]), /needs-human · example[\s\S]*progress · ended/);
});

test("a missing task file leaves the watcher unattached", (t) => {
  const { session, taskDir, invoke } = chatFixture(t);
  assert.throws(() => invoke(["claude-progress", session, join(taskDir, "missing.output")]), /output file is unavailable/i);
  assert.match(invoke(["claude-progress", session]), /No task attached/);
});

const question = "Which findings would you like to fix, if any?";
const proposalOutput = "await-fixes · example\nBB-002 · P2 · selector\nBB-003 · P3 · paging\nRepair question · " + question + "\n";

test("Claude must ask on the completion turn when its summary omits the repair question", (t) => {
  const { session, log, follow, invoke, hook } = chatFixture(t);
  // The watcher may read the proposal before the worker flushes its exit line.
  writeFileSync(log, proposalOutput);
  assert.match(invoke(["claude-progress", session, log]), /progress · running/);
  appendFileSync(log, "Pipeline exited with code 0\n");
  const stdout = invoke(["claude-progress", session]);
  const notice = hook("PostToolUse", { tool_input: { command: follow }, tool_response: { stdout } });
  assert.ok(notice.hookSpecificOutput.additionalContext.includes(question));
  const correction = hook("Stop", { last_assistant_message: "BB-002 and BB-003 are pending." });
  assert.equal(correction.decision, "block");
  assert.ok(correction.reason.includes(question));
  assert.deepEqual(hook("Stop", { last_assistant_message: question, stop_hook_active: true }), {});
  assert.deepEqual(hook("Stop", { last_assistant_message: "Later turn" }), {});
});

test("a foreground quality gate delivers its question once and respects the next user reply", (t) => {
  const { worker, hook } = chatFixture(t);
  const complete = () => hook("PostToolUse", { tool_input: { command: worker },
    tool_response: { stdout: proposalOutput + "Pipeline exited with code 0\n" } });
  assert.ok(complete().hookSpecificOutput?.additionalContext.includes(question));
  assert.deepEqual(hook("Stop", { last_assistant_message: "Here are the findings. " + question }), {});
  assert.deepEqual(hook("Stop", { last_assistant_message: "Later turn" }), {});
  complete();
  hook("UserPromptSubmit", { prompt: "Leave them pending." });
  assert.deepEqual(hook("Stop", { last_assistant_message: "Both remain pending." }), {});
});

test("the native Desktop exit footer still arms the question and allows explicit choices in the reply", (t) => {
  const { session, log, follow, invoke, hook } = chatFixture(t);
  writeFileSync(log, proposalOutput + "Pipeline exited with code 0\n\n[exited with code 0]\n\n");
  const stdout = invoke(["claude-progress", session, log]);
  const notice = hook("PostToolUse", { tool_input: { command: follow }, tool_response: { stdout } });
  assert.ok(notice.hookSpecificOutput.additionalContext.includes(question));
  assert.deepEqual(hook("Stop", { last_assistant_message:
    "Which findings would you like to fix, if any: BB-002, BB-003, both, or none?" }), {});
});

test("the main chat uses the saved checkpoint when a blocked review also has findings", (t) => {
  const { session, log, follow, invoke, hook } = chatFixture(t);
  writeFileSync(log, "needs-human · example\nMissing evidence · Keyboard navigation\nPipeline exited with code 2\n");
  const stdout = invoke(["claude-progress", session, log]);
  const notice = hook("PostToolUse", { tool_input: { command: follow }, tool_response: { stdout } });
  assert.match(notice.systemMessage, /Missing evidence · Keyboard navigation/);
  assert.match(notice.hookSpecificOutput.additionalContext, /needs-human ask only for the specific missing evidence/);
  assert.match(notice.hookSpecificOutput.additionalContext, /only at await-fixes for quality/);
  assert.deepEqual(hook("Stop", { last_assistant_message: "Can you supply the missing keyboard check?" }), {});
});

test("a chained repair and resume attaches as soon as Bash returns the task", (t) => {
  const { session, worker, taskId, log, hook, invoke } = chatFixture(t);
  const launch = command => hook("PostToolUse", {
    tool_input: { command, run_in_background: true },
    tool_response: { backgroundTaskId: taskId, backgroundOutputPath: log },
  });
  writeFileSync(log, "Starting implement 2/4\n");
  assert.deepEqual(launch(`echo 'repair && ${worker}'`), {});
  launch(`sed -i '' 's/old/new/' tasks.md && ! grep -q old tasks.md && ${worker}`);
  assert.equal(hook("Stop", { background_tasks: [{ id: taskId }] }).decision, "block");
  assert.match(invoke(["claude-progress", session]), /Starting implement 2\/4/);
});

test("the executable attaches its own Desktop output even behind an opaque shell wrapper", (t) => {
  const { root, env, session, taskDir, taskId, log, worker, hook, invoke } = chatFixture(t);
  writeFileSync(log, "Pipeline exited with code 0\n");
  hook("PostToolUse", { tool_input: { command: worker },
    tool_response: { backgroundTaskId: taskId, backgroundOutputPath: log } });
  invoke(["claude-progress", session]);
  const next = join(taskDir, "real-worker.output");
  const out = openSync(next, "w");
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
    const launched = spawnSync("sh", ["-c", 'runner=$1; "$runner" start-development INVALID', "sh", fileURLToPath(launcher)], {
      cwd: root, env: { ...env, CLAUDE_CODE_SESSION_ID: session }, stdio: ["ignore", out, out],
    });
    assert.equal(launched.status, 1);
  } finally {
    closeSync(out);
  }
  assert.equal(hook("Stop", { background_tasks: [] }).decision, "block");
  assert.match(invoke(["claude-progress", session]), /Feature ID[\s\S]*Pipeline exited with code 1[\s\S]*progress · ended/);
  assert.deepEqual(hook("Stop", { background_tasks: [] }), {});
});

test("a launcher error before Node starts is reported to the attached Desktop chat", (t) => {
  const { root, env, session, log, invoke, hook } = chatFixture(t);
  const out = openSync(log, "w");
  try {
    const result = spawnSync(fileURLToPath(launcher), ["quality-gate", "example"], {
      cwd: root, env: { ...env, CLAUDE_CODE_SESSION_ID: session, GIT_CEILING_DIRECTORIES: root },
      stdio: ["ignore", out, out],
    });
    assert.notEqual(result.status, 0);
  } finally {
    closeSync(out);
  }
  assert.equal(hook("Stop", {}).decision, "block");
  assert.match(invoke(["claude-progress", session]), /git repository[\s\S]*Pipeline exited with code 1[\s\S]*progress · ended/);
});
