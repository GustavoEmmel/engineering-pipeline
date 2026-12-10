import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { Workflow } from "../dist/workflow.js";

const plan = {
  status: "ready",
  summary: "Plan",
  spec: "S1",
  design: "D1",
  acceptance: "A1",
  contract: "Original contract",
  tasks: ["First", "Second"],
  qaFocus: [],
};
const done = {
  status: "done",
  summary: "Implemented",
  evidence: ["node --test: 2 passed"],
};
const pass = {
  status: "pass",
  summary: "Verified",
  evidence: ["working tree and test results"],
  findings: [],
  gaps: [],
};
const findings = {
  ...pass,
  status: "findings",
  findings: [
    {
      id: "QA1",
      severity: "P1",
      requirement: "A1",
      expected: "x",
      actual: "y",
      evidence: "observed y",
    },
  ],
};
function fixture(t, reviews = [], worker = () => done) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pipeline-flow-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const calls = [];
  const providers = {
    async claude(pin, cwd, prompt, schema, write) {
      calls.push({ pin, prompt });
      if (write) return schema.parse(worker(prompt));
      return schema.parse(
        prompt.includes("ordered, independently") ? plan : pass,
      );
    },
    async codex(pin, cwd, prompt, schema) {
      calls.push({ pin, prompt });
      return schema.parse(reviews.shift() || pass);
    },
  };
  const flow = new Workflow(root, "feature", "a feature", undefined, providers);
  return { flow, root, calls, providers };
}
test("both phases preserve pins, reuse the original contract and require two distinct approvals", async (t) => {
  const { flow, root, calls, providers } = fixture(t, [findings, pass, pass]);
  assert.equal(await flow.run("development"), "await-ui");
  assert.equal(await flow.run("quality"), "await-ui");
  assert.throws(() => flow.approveFinal(), /pass first/);
  flow.approveUI("Accepted S1");
  const resumed = new Workflow(
    root,
    "feature",
    undefined,
    undefined,
    providers,
  );
  assert.equal(await resumed.run("quality"), "await-final");
  assert.equal(resumed.state.fixes, 1);
  const expectedRoles = [
    "architect",
    "developer",
    "developer",
    "architect",
    "reviewer",
    "developer",
    "reviewer",
    "reviewer",
  ];
  assert.deepEqual(
    calls.map((c) => c.pin),
    expectedRoles.map((role) => flow.settings.models[role]),
  );
  assert.ok(
    calls[5].prompt.includes("Original contract") &&
      calls[5].prompt.includes("QA1"),
  );
  assert.ok(!calls.at(-1).prompt.includes("QA1"));
  resumed.approveFinal();
  assert.equal(resumed.state.next, "approved");
  assert.ok(
    readdirSync(join(flow.dir, "quality-gate")).includes("final-report.json"),
  );
});
test("dirty revisions invalidate approval, including an unstaged change to an untracked file", async (t) => {
  const { flow, root } = fixture(t);
  await flow.run("development");
  const file = join(root, "new.txt");
  writeFileSync(file, "one");
  flow.approveUI();
  writeFileSync(file, "two");
  await assert.rejects(flow.run("quality"), /Reviewed files changed/);
  flow.approveUI();
  await flow.run("quality");
  writeFileSync(file, "three");
  assert.throws(() => flow.approveFinal(), /Reviewed files changed/);
});
test("interrupted providers leave a resumable checkpoint", async (t) => {
  let first = true;
  const { flow, root, providers } = fixture(t, [], () => {
    if (first) {
      first = false;
      throw Error("provider quota");
    }
    return done;
  });
  await assert.rejects(flow.run("development"), /provider quota/);
  const next = new Workflow(root, "feature", undefined, undefined, providers);
  assert.equal(next.state.next, "implement");
  assert.equal(next.state.task, 0);
  assert.equal(await next.run("development"), "await-ui");
});
test("repair budget and unresolved coverage cannot pass the gate", async (t) => {
  const { flow } = fixture(t, [findings, findings, findings, findings]);
  await flow.run("development");
  flow.approveUI();
  assert.equal(await flow.run("quality"), "needs-human");
  assert.equal(flow.state.fixes, 3);
  assert.throws(() => flow.approveFinal(), /pass first/);
});
test("rejects changed implementation contract and unsupported verdicts", async (t) => {
  const { flow } = fixture(t, [{ ...pass, evidence: [] }]);
  await flow.run("development");
  flow.approveUI();
  await assert.rejects(flow.run("quality"), /missing evidence/);
  const contract = join(flow.dir, "implementation-contract.md");
  writeFileSync(contract, readFileSync(contract, "utf8") + "changed");
  assert.throws(() => flow.approveUI(), /implementation contract changed/);
});

test("specialist QA receives approved scope in a fresh pinned session", async (t) => {
  const { flow, calls } = fixture(t, [pass, findings, pass, pass]);
  await flow.run("development");
  flow.state.plan.qaFocus = ["data integrity", "data integrity"];
  flow.approveUI("Archived rows are included");
  assert.equal(await flow.run("quality"), "await-final");
  const specialist = calls.filter((c) =>
    c.prompt.includes("Independent specialist assignment:"),
  );
  assert.equal(specialist.length, 1);
  assert.deepEqual(specialist[0].pin, flow.settings.models.reviewer);
  assert.ok(specialist[0].prompt.includes("Archived rows are included"));
  assert.ok(calls.find((c) => c.prompt.includes("data integrity/QA1")));
  assert.ok(!calls.at(-1).prompt.includes("QA1"));
});
