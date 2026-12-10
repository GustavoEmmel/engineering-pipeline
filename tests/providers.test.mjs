import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  cpSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

async function fixture(t) {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pipeline-providers-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  for (const pkg of ["zod", "yaml"])
    symlinkSync(
      join(repo, "node_modules", pkg),
      join(root, "node_modules", pkg),
    );
  cpSync(join(repo,"pricing.json"),join(root,"pricing.json"));
  cpSync(join(repo, "dist"), join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  const set = (bin, code) =>
    writeFileSync(
      join(root, "node_modules/.bin", bin),
      "#!/usr/bin/env node\n" + code,
      { mode: 0o755 },
    );
  const providers = await import(
    pathToFileURL(join(root, "dist/providers.js")).href
  );
  return { providers, root, set };
}
test("Claude rejects switched usage, an unexpected session model and unverified results", async (t) => {
  const { providers, root, set } = await fixture(t);
  const pin = { model: "claude-fable-5-2", effort: "xhigh" };
  for (const [events, message] of [
    [[{ type: "system", subtype: "init", model: "other" }], /different model/],
    [
      [
        {
          type: "result",
          subtype: "success",
          modelUsage: { other: {} },
          structured_output: { ready: true },
        },
      ],
      /does not match/,
    ],
    [
      [
        {
          type: "result",
          subtype: "success",
          structured_output: { ready: true },
        },
      ],
      /does not match/,
    ],
  ]) {
    set(
      "claude",
      "process.stdin.resume(); process.stdin.on('end',()=>console.log(" +
        JSON.stringify(events.map((e) => JSON.stringify(e)).join("\n")) +
        "));",
    );
    await assert.rejects(
      providers.claudeRun(
        pin,
        root,
        "probe",
        z.strictObject({ ready: z.boolean() }),
        false,
      ),
      message,
    );
  }
});
test("Codex rejects unavailable effort, mismatched startup and a rerouted turn", async (t) => {
  const { providers, root, set } = await fixture(t);
  const pin = { model: "gpt-6.2-astra", effort: "xhigh" };
  for (const [mode, message] of [
    ["catalog", /unavailable/],
    ["startup", /did not confirm/],
    ["reroute", /reroute/],
  ]) {
    set(
      "codex",
      `
      const mode=${JSON.stringify(mode)}, pin=${JSON.stringify(pin)};
      const send=v=>console.log(JSON.stringify(v));
      require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
        const {id,method,params}=JSON.parse(line);
        if(id===undefined)return;
        if(method==="initialize")send({id,result:{}});
        if(method==="model/list")send({id,result:{data:[{model:pin.model,supportedReasoningEfforts:mode==="catalog"?[]:[{reasoningEffort:pin.effort}]}]}});
        if(method==="thread/start"){
          if(params.allowProviderModelFallback!==false)process.exit(2);
          send({id,result:{model:mode==="startup"?"other":pin.model,modelProvider:"openai",reasoningEffort:pin.effort,thread:{id:"test"}}});
        }
        if(method==="turn/start"){
          send({id,result:{}});
          send({method:"model/rerouted",params:{toModel:"other"}});
        }
      });
    `,
    );
    await assert.rejects(
      providers.codexRun(
        pin,
        root,
        "probe",
        z.strictObject({ ready: z.boolean() }),
      ),
      message,
    );
  }
});

test("the saved Claude audit distinguishes reported usage from requested effort", async (t) => {
  const { providers, root, set } = await fixture(t);
  const { auditAttempt, modelHistory } = await import("../dist/audit.js");
  const pin = { model: "claude-opus-5-5", effort: "xhigh" };
  const events = [
    {
      type: "system",
      subtype: "init",
      model: pin.model,
      session_id: "provider-session",
    },
    {
      type: "result",
      subtype: "success",
      session_id: "provider-session",
      modelUsage: { [pin.model]: { inputTokens: 12, outputTokens: 4 } },
      structured_output: { ready: true },
    },
  ];
  set(
    "claude",
    "process.stdin.resume();process.stdin.on('end',()=>console.log(" +
      JSON.stringify(events.map((e) => JSON.stringify(e)).join("\n")) +
      "));",
  );
  await providers.claudeRun(
    pin,
    root,
    "probe",
    z.strictObject({ ready: z.boolean() }),
    false,
    undefined,
    false,
    auditAttempt(root, "fix", pin),
  );
  const [entry] = modelHistory(root);
  assert.equal(entry.reported, pin.model);
  assert.equal(entry.status, "verified");
  assert.equal(entry.effort, "xhigh (requested)");
  assert.equal(entry.session, "provider-session");
  const fs = await import("node:fs");
  const markdown = fs.readFileSync(join(root, "model-audit.md"), "utf8");
  assert.ok(
    markdown.includes(
      "claude-opus-5-5 | claude-opus-5-5 | xhigh (requested) | verified",
    ),
  );
  assert.ok(markdown.includes("[provider-session](quality-gate/models/"));
});

test("Claude streams visible text before the worker can finish", async (t) => {
  const { providers, root, set } = await fixture(t);
  const pin = { model: "claude-fable-5-2", effort: "xhigh" };
  const seen = join(root, "progress-seen");
  const updates = [];
  t.mock.method(console, "log", (line) => {
    updates.push(line);
    if (line.includes("Checking acceptance criteria")) writeFileSync(seen, "");
  });
  set("claude", `
    import { existsSync } from "node:fs";
    const pin = ${JSON.stringify(pin)};
    const send = event => console.log(JSON.stringify(event));
    const stream = event => send({type: "stream_event", event});
    send({type: "system", subtype: "init", model: pin.model, session_id: "claude-test"});
    stream({type: "message_start", message: {id: "reply", model: pin.model}});
    stream({type: "content_block_delta", index: 0, delta: {type: "thinking_delta", thinking: "private thought"}});
    stream({type: "content_block_delta", index: 1, delta: {type: "text_delta", text: "Checking acceptance "}});
    stream({type: "content_block_delta", index: 1, delta: {type: "text_delta", text: "criteria"}});
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(seen)})) return;
      clearInterval(timer);
      clearTimeout(deadline);
      send({type: "assistant", message: {id: "reply", model: pin.model, content: [{type: "text", text: "Checking acceptance criteria"}]}});
      send({type: "result", subtype: "success", modelUsage: {[pin.model]: {}}, structured_output: {ready: true}});
    }, 20);
    const deadline = setTimeout(() => {
      console.error("Claude commentary was not delivered before completion");
      process.exit(1);
    }, 3500);
  `);
  const value = await providers.claudeRun(pin, root, "probe", z.object({ready: z.boolean()}), false);
  assert.deepEqual(value, {ready: true});
  assert.equal(updates.filter((line) => line.includes("Checking acceptance criteria")).length, 1);
  assert.ok(updates.every((line) => !line.includes("private thought")));
});

test("Codex streams commentary before the review verdict is returned", async (t) => {
  const { providers, root, set } = await fixture(t);
  const pin = { model: "gpt-6.2-astra", effort: "xhigh" };
  const seen = join(root, "progress-seen");
  const updates = [];
  t.mock.method(console, "log", (line) => {
    updates.push(line);
    if (line.includes("Reviewing the diff")) writeFileSync(seen, "");
  });
  set("codex", `
    import { existsSync } from "node:fs";
    import { createInterface } from "node:readline";
    const pin = ${JSON.stringify(pin)};
    const send = event => console.log(JSON.stringify(event));
    const notify = (method, params) => send({method, params: {threadId: "review", turnId: "turn", ...params}});
    const item = {id: "message", type: "agentMessage", phase: "commentary", text: ""};
    createInterface({input: process.stdin}).on("line", line => {
      const {id, method} = JSON.parse(line);
      if (method === "initialize") send({id, result: {}});
      if (method === "model/list") send({id, result: {data: [{model: pin.model, supportedReasoningEfforts: [{reasoningEffort: pin.effort}]}]}});
      if (method === "thread/start") send({id, result: {model: pin.model, modelProvider: "openai", reasoningEffort: pin.effort, thread: {id: "review"}}});
      if (method !== "turn/start") return;
      send({id, result: {turn: {id: "turn"}}});
      notify("item/started", {item});
      notify("item/agentMessage/delta", {itemId: item.id, delta: "Reviewing the "});
      notify("item/agentMessage/delta", {itemId: item.id, delta: "diff"});
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(seen)})) return;
        clearInterval(timer);
        clearTimeout(deadline);
        notify("item/completed", {item: {...item, text: "Reviewing the diff"}});
        const verdict = {...item, id: "verdict", phase: "final_answer"};
        notify("item/started", {item: verdict});
        notify("item/agentMessage/delta", {itemId: verdict.id, delta: '{"ready":true}'});
        notify("item/completed", {item: {...verdict, text: '{"ready":true}'}});
        notify("turn/completed", {turn: {id: "turn", status: "completed"}});
      }, 20);
      const deadline = setTimeout(() => {
        console.error("Codex commentary was not delivered before completion");
        process.exit(1);
      }, 3500);
    });
  `);
  const value = await providers.codexRun(pin, root, "probe", z.object({ready: z.boolean()}));
  assert.deepEqual(value, {ready: true});
  assert.equal(updates.filter((line) => line.includes("Reviewing the diff")).length, 1);
  assert.ok(updates.every((line) => !line.includes('{"ready":true}')));
});
