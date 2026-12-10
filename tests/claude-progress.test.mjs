import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = new URL("../bin/engineering-pipeline", import.meta.url);

test("Claude receives incremental progress and keeps the turn open until the pipeline exits", (t) => {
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
