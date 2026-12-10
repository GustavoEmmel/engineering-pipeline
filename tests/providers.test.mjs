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
