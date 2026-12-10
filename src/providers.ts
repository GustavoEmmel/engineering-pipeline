import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { tool, type Pin } from "./config.js";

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
    },
  };
  const tools = write
    ? "Read,Glob,Grep,Edit,Write,Bash,StructuredOutput"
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
    "--no-session-persistence",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" })),
    "--append-system-prompt",
    policy,
  ];
  // Restricted mode confines file reads to the working directory and declared skill bundle.
  if (skill) args.push("--add-dir", skill);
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
  try {
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      stderr = (stderr + data).slice(-2000);
    });
    child.stdin.on("error", () => {});
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end(prompt);
    const code = await done;
    if (!stdout.trim())
      throw Error(stderr.trim() || "Claude returned no result");
    const result = JSON.parse(stdout);
    if (code !== 0 || result.is_error || result.subtype !== "success") {
      throw Error(
        String(result.result || result.errors || stderr || result.subtype),
      );
    }
    const used = Object.keys(result.modelUsage ?? {});
    if (used.length !== 1 || used[0] !== pin.model) {
      throw Error(
        "Model usage does not match pin " +
          pin.model +
          ": " +
          JSON.stringify(used),
      );
    }
    return schema.parse(result.structured_output);
  } finally {
    process.removeListener("exit", cleanup);
  }
}

// The app-server handshake confirms the resolved model before a review receives its input.
export async function codexRun<T extends z.ZodType>(
  pin: Pin,
  project: string,
  prompt: string,
  schema: T,
): Promise<z.output<T>> {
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
      } else if (msg.method === "model/rerouted") {
        fail(Error("Codex reported a model reroute. Review stopped."));
      } else if (
        msg.method === "item/completed" &&
        msg.params.item.type === "agentMessage"
      ) {
        answer = msg.params.item.text;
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
    if (
      thread.model !== pin.model ||
      thread.modelProvider !== "openai" ||
      thread.reasoningEffort !== pin.effort
    ) {
      throw Error(
        "Codex did not confirm the requested model, provider and effort.",
      );
    }
    await rpc("turn/start", {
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
    return schema.parse(JSON.parse(answer));
  } finally {
    process.removeListener("exit", cleanup);
    child.kill();
    rmSync(scratch, { force: true, recursive: true });
  }
}
