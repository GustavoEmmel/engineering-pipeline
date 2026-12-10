import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { tool, type Pin } from "./config.js";
import { workerProgress } from "./progress.js";

import { claudeUsage, codexUsage, prices, type Usage } from "./usage.js";
import type { Observer } from "./audit.js";

export const profileDir = join(
  homedir(),
  ".config/engineering-pipeline/claude",
);
export function claudeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (existsSync(profileDir)) {
    env.CLAUDE_CONFIG_DIR = profileDir;
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ])
      delete env[key];
  }
  return env;
}

export const policy = [
  "You are one worker in a local engineering pipeline. The orchestrator owns all delegation, routing and checkpoints.",
  "Perform only the assigned stage. Use the repository guidance and named skill references relevant to this stage.",
  "Send brief user-facing progress updates when starting substantive work or reaching a milestone. Return the final evidence in the requested structured format.",
  "Do not start another agent or model, call an AI CLI through a shell, post reviews, push, commit or merge.",
  "Use defensive source review for security, with mitigations and regression assertions. Do not develop exploits, attempt intrusion or reproduce vulnerabilities.",
  "Use local development fixtures for ordinary functional QA. Report missing evidence or required human decisions as blocked.",
].join("\n");

export async function claudeRun<T extends z.ZodType>(
  pin: Pin,
  cwd: string,
  prompt: string,
  schema: T,
  write: boolean,
  skill?: string,
  verify = false,
  observe?: Observer,
): Promise<z.output<T>> {
  const settings = {
    availableModels: [pin.model],
    fallbackModel: [],
    switchModelsOnFlag: false,
    effortLevel: pin.effort,
    disableAllHooks: true,
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyWrite: [...(skill ? [skill] : []), ...(verify ? [cwd] : [])],
      },
    },
  };
  const tools = write
    ? "Read,Glob,Grep,Edit,Write,Bash,StructuredOutput"
    : verify
      ? "Read,Glob,Grep,Bash,StructuredOutput"
      : "Read,Glob,Grep,StructuredOutput";
  const args = [
    "-p",
    "--safe-mode",
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--settings",
    JSON.stringify(settings),
    "--model",
    pin.model,
    "--effort",
    pin.effort,
    "--tools",
    tools,
    "--permission-mode",
    write ? "acceptEdits" : "dontAsk",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--json-schema",
    JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" })),
    "--append-system-prompt",
    policy,
  ];
  // Restricted mode confines file reads to the working directory and declared skill bundle.
  if (skill) args.push("--add-dir", skill);
  if (write || verify) args.push("--allowedTools", "Bash");
  const env = {
    ...claudeEnv(),
    CLAUDE_CODE_EFFORT_LEVEL: pin.effort,
    CLAUDE_CODE_DISABLE_ULTRATHINK: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_SUBAGENT_MODEL: pin.model,
    ANTHROPIC_SMALL_FAST_MODEL: pin.model,
  };
  Reflect.deleteProperty(env, "CLAUDECODE");
  const child = spawn(tool("claude"), args, { cwd, env, stdio: "pipe" });
  const cleanup = () => child.kill();
  process.once("exit", cleanup);
  const progress = workerProgress(pin.model);
  try {
    let result: any,
      streamError: Error | undefined,
      stderr = "";
    let messageId: string | undefined;
    let streamedMessageId: string | undefined;
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const event = JSON.parse(line);
        if (event.type === "system" && event.subtype === "init")
          observe?.({
            status: "selected",
            model: event.model,
            sessionId: event.session_id,
          });
        if (event.type === "result") result = event;
        if (
          event.type === "system" &&
          event.subtype === "init" &&
          event.model !== pin.model
        )
          throw Error(
            "Claude initialized with a different model: " + event.model,
          );
        if (event.type === "stream_event") {
          const partial = event.event;
          if (partial.type === "message_start") {
            if (partial.message.model !== pin.model)
              throw Error(
                "Claude reported an unexpected model: " + partial.message.model,
              );
            messageId = partial.message.id;
          } else if (
            partial.type === "content_block_delta" &&
            partial.delta.type === "text_delta"
          ) {
            streamedMessageId = messageId;
            progress.text(partial.delta.text);
          } else if (partial.type === "content_block_stop") {
            progress.flush();
          }
        }
        if (event.type === "assistant" && !event.isApiErrorMessage) {
          if (event.message.model !== pin.model)
            throw Error(
              "Claude reported an unexpected model: " + event.message.model,
            );
          for (const part of event.message.content ?? []) {
            if (part.type === "tool_use") {
              const input = part.input ?? {};
              const target =
                input.file_path ??
                input.pattern ??
                input.command ??
                input.description ??
                "";
              progress.activity(
                ("Using " + part.name + " " + String(target).split("\n")[0])
                  .slice(0, 160)
                  .trimEnd(),
              );
            }
            if (
              part.type === "text" &&
              (!streamedMessageId || event.message.id !== streamedMessageId)
            )
              progress.activity(part.text);
          }
        }
      } catch (e) {
        streamError = e as Error;
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      stderr = (stderr + data).slice(-2000);
    });
    child.stdin.on("error", () => {});
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    // Supply the active skill in the first request so each fresh worker can select the references its stage needs.
    const instruction = skill
      ? prompt +
        "\nThe following is the complete active SKILL.md. Read other references only as required by the current stage. The orchestrator handles writing the returned plan and evidence, approvals and model routing.\n" +
        readFileSync(join(skill, "SKILL.md"), "utf8")
      : prompt;
    child.stdin.end(instruction);
    const code = await done;
    if (streamError) throw streamError;
    if (!result) throw Error(stderr.trim() || "Claude returned no result");
    const metrics = claudeUsage(result.modelUsage);
    if (metrics)
      observe?.({ status: "usage", metrics, sessionId: result.session_id });
    if (code !== 0 || result.is_error || result.subtype !== "success") {
      throw Error(
        String(result.result || result.errors || stderr || result.subtype),
      );
    }
    const used = Object.keys(result.modelUsage ?? {});
    const canonical = result.modelUsage?.[used[0]]?.canonicalModel;
    if (
      used.length !== 1 ||
      used[0] !== pin.model ||
      (canonical && canonical !== pin.model)
    ) {
      observe?.({
        status: "failed",
        reportedModels: used,
        model: canonical || used.join(", "),
        sessionId: result.session_id,
      });
      throw Error(
        "Model usage does not match pin " +
          pin.model +
          ": " +
          JSON.stringify(used),
      );
    }
    const value = schema.parse(result.structured_output);
    observe?.({
      status: "verified",
      model: used[0],
      sessionId: result.session_id,
      reportedModels: used,
      usage: result.modelUsage,
    });
    return value;
  } catch (e) {
    observe?.({ status: "failed", error: (e as Error).message });
    throw e;
  } finally {
    progress.close();
    process.removeListener("exit", cleanup);
  }
}

// The app-server handshake confirms the resolved model before a review receives its input.
export async function codexRun<T extends z.ZodType>(
  pin: Pin,
  project: string,
  prompt: string,
  schema: T,
  observe?: Observer,
): Promise<z.output<T>> {
  const rate = prices()[pin.model];
  let metrics: Usage | undefined;
  const scratch = mkdtempSync(join(tmpdir(), "engineering-review-"));
  const args = [
    "app-server",
    "--stdio",
    ...[
      "multi_agent",
      "multi_agent_v2",
      "apps",
      "plugins",
      "hooks",
      "memories",
    ].flatMap((key) => ["--disable", key]),
    "-c",
    "mcp_servers={}",
  ];
  const child = spawn(tool("codex"), args, { cwd: scratch, stdio: "pipe" });
  const cleanup = () => child.kill();
  process.once("exit", cleanup);
  const progress = workerProgress(pin.model);
  const publicMessages = new Map<string, boolean>();
  const pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  let next = 0,
    answer = "",
    stderr = "",
    ended = false;
  let resolveTurn!: () => void, rejectTurn!: (e: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  void finished.catch(() => {});
  function fail(e: Error) {
    ended = true;
    for (const waiter of pending.values()) waiter.reject(e);
    pending.clear();
    rejectTurn(e);
    child.kill();
  }
  const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n");
  function rpc(method: string, params: object): Promise<any> {
    if (ended) return Promise.reject(Error("Codex disconnected"));
    const id = ++next;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }
  child.stderr.setEncoding("utf8").on("data", (data) => {
    stderr = (stderr + data).slice(-1500);
  });
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.once("exit", (code) =>
    fail(Error("Codex exited (" + code + ") " + stderr)),
  );
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.method && msg.id !== undefined) {
        send({
          id: msg.id,
          error: {
            code: -32601,
            message: "Interactive tool unavailable in a pipeline review",
          },
        });
      } else if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (msg.error) p?.reject(Error(msg.error.message));
        else p?.resolve(msg.result);
        pending.delete(msg.id);
      } else if (msg.method === "thread/tokenUsage/updated") {
        const usage = msg.params.tokenUsage;
        metrics = codexUsage(metrics, usage.total, usage.last, rate);
        observe?.({
          status: "usage",
          metrics,
          sessionId: msg.params.threadId,
          turnId: msg.params.turnId,
        });
      } else if (msg.method === "model/rerouted") {
        observe?.({
          status: "rerouted",
          model: msg.params.toModel,
          sessionId: msg.params.threadId,
          turnId: msg.params.turnId,
        });
        fail(Error("Codex reported a model reroute. Review stopped."));
      } else if (msg.method === "item/started") {
        const item = msg.params.item;
        if (
          item.type === "agentMessage" &&
          (item.phase === "commentary" || item.phase === "partial_answer")
        )
          publicMessages.set(item.id, false);
        if (item.type === "commandExecution")
          progress.activity("Running a shell check");
        if (item.type === "webSearch") progress.activity("Searching the web");
      } else if (msg.method === "item/agentMessage/delta") {
        const { itemId, delta } = msg.params;
        if (publicMessages.has(itemId)) {
          publicMessages.set(itemId, true);
          progress.text(delta);
        }
      } else if (msg.method === "item/completed") {
        const item = msg.params.item;
        if (item.type === "agentMessage") {
          if (item.phase === "commentary" || item.phase === "partial_answer") {
            if (publicMessages.get(item.id)) progress.flush();
            else progress.activity(item.text);
          } else answer = item.text;
          publicMessages.delete(item.id);
        }
        if (item.type === "commandExecution" && typeof item.exitCode === "number")
          progress.activity("Shell check exited with code " + item.exitCode);
      } else if (msg.method === "turn/completed") {
        const turn = msg.params.turn;
        if (turn.status === "completed") resolveTurn();
        else fail(Error(turn.error?.message || "Codex turn " + turn.status));
      }
    } catch (e) {
      fail(e as Error);
    }
  });
  try {
    await rpc("initialize", {
      clientInfo: { name: "engineering_pipeline", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    let cursor = null,
      supported = false;
    do {
      const page: any = await rpc("model/list", {
        cursor,
        limit: 100,
        modelProvider: "openai",
      });
      supported = page.data.some(
        (m: any) =>
          m.model === pin.model &&
          m.supportedReasoningEfforts.some(
            (r: any) => r.reasoningEffort === pin.effort,
          ),
      );
      cursor = page.nextCursor;
    } while (!supported && cursor);
    if (!supported)
      throw Error(
        "Model/effort unavailable in Codex catalog: " +
          pin.model +
          " " +
          pin.effort,
      );
    const thread = await rpc("thread/start", {
      model: pin.model,
      modelProvider: "openai",
      allowProviderModelFallback: false,
      ephemeral: true,
      cwd: scratch,
      sandbox: "workspace-write",
      approvalPolicy: "never",
      selectedCapabilityRoots: [],
      developerInstructions:
        policy +
        "\nThe project is read-only. Use the scratch workspace for temporary evidence and test output. Never read other pipeline agents’ reports unless explicitly supplied.",
      config: {
        model_reasoning_effort: pin.effort,
        "agents.max_depth": 0,
        "sandbox_workspace_write.network_access": false,
      },
    });
    observe?.({
      status: "selected",
      model: thread.model,
      effort: thread.reasoningEffort,
      sessionId: thread.thread.id,
    });
    if (
      thread.model !== pin.model ||
      thread.modelProvider !== "openai" ||
      thread.reasoningEffort !== pin.effort
    ) {
      throw Error(
        "Codex did not confirm the requested model, provider and effort.",
      );
    }
    const started = await rpc("turn/start", {
      threadId: thread.thread.id,
      model: pin.model,
      effort: pin.effort,
      input: [
        {
          type: "text",
          text: "Project checkout: " + project + "\n" + prompt,
          text_elements: [],
        },
      ],
      outputSchema: z.toJSONSchema(schema, { target: "draft-7" }),
    });
    await finished;
    const value = schema.parse(JSON.parse(answer));
    observe?.({
      status: "verified",
      model: thread.model,
      effort: thread.reasoningEffort,
      sessionId: thread.thread.id,
      turnId: started.turn?.id,
    });
    return value;
  } catch (e) {
    observe?.({ status: "failed", error: (e as Error).message });
    throw e;
  } finally {
    progress.close();
    process.removeListener("exit", cleanup);
    child.kill();
    rmSync(scratch, { force: true, recursive: true });
  }
}
