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
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
function fixture(t, reviews = [], worker = () => done, verification = pass, planned = plan) {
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
        prompt.includes("ordered, independently") ? planned : verification,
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

async function approveDevelopment(flow) {
  assert.equal(await flow.run("development"), "await-plan");
  flow.approvePlan();
  assert.equal(await flow.run("development"), "await-tasks");
  flow.approveTasks();
}

test("implementation waits for separate approvals of the current plan and task list", async (t) => {
  const { flow, root, calls, providers } = fixture(t);
  assert.equal(await flow.run("development"), "await-plan");
  assert.equal(calls.length, 1);
  assert.throws(() => flow.approveTasks(), /plan/);
  const resumed = new Workflow(root, "feature", undefined, undefined, providers);
  resumed.approvePlan();
  assert.equal(await resumed.run("development"), "await-tasks");
  assert.equal(calls.length, 1);
  const taskFile = join(flow.dir, "tasks.md");
  writeFileSync(taskFile, "1. Unapproved work\n");
  assert.throws(() => resumed.approveTasks(), /changed/);
  resumed.clarify("Revise the draft before implementation");
  assert.equal(await resumed.run("development"), "await-plan");
  assert.equal(calls.length, 2);
  assert.throws(() => resumed.approveTasks(), /plan/);
  resumed.approvePlan();
  resumed.approveTasks();
  assert.equal(await resumed.run("development"), "await-ui");
  assert.equal(calls.length, 5);
});

test("both phases preserve pins, reuse the original contract and wait for fix approval", async (t) => {
  const { flow, root, calls, providers } = fixture(t, [findings, pass, pass]);
  await approveDevelopment(flow);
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
  assert.equal(await resumed.run("quality"), "await-fixes");
  assert.equal(await resumed.run("quality"), "await-fixes");
  assert.equal(calls.length, 5);
  resumed.approveFixes("quality", ["QA1"]);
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
  const rules = readFileSync(new URL("../development-rules.md", import.meta.url), "utf8").trim();
  assert.match(rules, /reuse/i);
  assert.match(rules, /search, filtering and pagination on the backend/i);
  assert.match(rules, /never use raw native HTML/i);
  for (const { prompt } of calls) assert.ok(prompt.startsWith(rules));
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
  await approveDevelopment(flow);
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
  await approveDevelopment(flow);
  await assert.rejects(flow.run("development"), /provider quota/);
  const next = new Workflow(root, "feature", undefined, undefined, providers);
  assert.equal(next.state.next, "implement");
  assert.equal(next.state.task, 0);
  assert.equal(await next.run("development"), "await-ui");
});
test("repair budget and unresolved coverage cannot pass the gate", async (t) => {
  const { flow } = fixture(t, [findings, findings, findings, findings]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(await flow.run("quality"), "await-fixes");
    flow.approveFixes("quality");
  }
  assert.equal(await flow.run("quality"), "needs-human");
  assert.match(flow.state.message, /repair limit/i);
  assert.equal(flow.state.fixes, 3);
  assert.throws(() => flow.approveFinal(), /pass first/);
});

test("a blocked review with findings asks for its missing evidence until a fresh review proposes repairs", async (t) => {
  const gaps = ["Keyboard navigation has not been checked.", "Missing narrow-width layout evidence."];
  const blocked = { ...findings, status: "blocked", summary: "UI checks incomplete.", gaps };
  const { flow, root, calls } = fixture(t, [blocked, findings]);
  const cli = (...args) => spawnSync(
    process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), ...args],
    { cwd: root, encoding: "utf8" },
  );
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  assert.equal(await flow.run("quality"), "needs-human");
  const waiting = cli("status", flow.id);
  assert.equal(waiting.status, 2);
  assert.match(waiting.stdout, /needs-human/);
  for (const gap of gaps) assert.ok(waiting.stdout.includes("Missing evidence · " + gap));
  assert.match(waiting.stdout, /Next step · Provide/);
  assert.doesNotMatch(waiting.stdout, /approve all findings|which findings|identify the findings to fix/i);
  const count = calls.length;
  const premature = cli("quality-gate", flow.id, "--approve-fixes", "--finding", "QA1");
  assert.equal(premature.status, 1);
  assert.match(premature.stderr, /not waiting for repair approval/i);
  assert.equal(await flow.run("quality"), "needs-human");
  assert.equal(calls.length, count);

  flow.approveUI("Browser evidence supplied for both checks.");
  assert.equal(await flow.run("quality"), "await-fixes");
  const ready = cli("status", flow.id);
  assert.equal(ready.status, 0);
  assert.match(ready.stdout, /await-fixes/);
  assert.match(ready.stdout, /QA1 · P1/);
  assert.match(ready.stdout, /Evidence · observed y/);
  assert.match(ready.stdout, /^Repair question · Which findings.*\?$/m);
  assert.doesNotMatch(ready.stdout, /Missing evidence/);
  assert.equal(flow.state.fixProposal.approvedIds, undefined);
  writeFileSync(join(root, "changed.txt"), "changed after review");
  const stale = cli("status", flow.id);
  assert.notEqual(stale.status, 0);
  assert.doesNotMatch(stale.stdout, /Repair question/);
});
test("rejects changed implementation contract and unsupported verdicts", async (t) => {
  const { flow } = fixture(t, [{ ...pass, evidence: [] }]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  await assert.rejects(flow.run("quality"), /missing evidence/);
  const contract = join(flow.dir, "implementation-contract.md");
  writeFileSync(contract, readFileSync(contract, "utf8") + "changed");
  assert.throws(() => flow.approveUI(), /implementation contract changed/);
});

test("specialist QA receives approved scope in a fresh pinned session", async (t) => {
  const { flow, calls } = fixture(t, [pass, findings, pass, pass]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.state.plan.qaFocus = ["data integrity", "data integrity"];
  flow.approveUI("Archived rows are included");
  assert.equal(await flow.run("quality"), "await-fixes");
  flow.approveFixes("quality", ["data integrity/QA1"]);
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

test("repair approval selects findings and expires when the reviewed checkout changes", async (t) => {
  const second = { ...findings.findings[0], id: "QA2", evidence: "separate finding" };
  const both = { ...findings, findings: [...findings.findings, second] };
  const { flow, root, calls } = fixture(t, [both, both, both]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  assert.equal(await flow.run("quality"), "await-fixes");
  assert.throws(() => flow.approveFixes("development"), /waiting/);
  assert.throws(() => flow.approveFixes("quality", ["UNKNOWN"]), /UNKNOWN/);
  writeFileSync(join(root, "changed.txt"), "unreviewed work");
  assert.throws(() => flow.approveFixes("quality", ["QA1"]), /changed/);
  flow.approveUI();
  assert.equal(await flow.run("quality"), "await-fixes");
  flow.approveFixes("quality", ["QA1"]);
  assert.equal(await flow.run("quality"), "await-fixes");
  assert.match(calls.at(-2).prompt, /QA1/);
  assert.doesNotMatch(calls.at(-2).prompt, /QA2/);
  assert.match(calls.at(-1).prompt, /QA2/);
  assert.equal(flow.state.fixes, 1);
});

test("a blocked partial repair with edits is independently reviewed before the next approval", async (t) => {
  const second = { ...findings.findings[0], id: "QA2", evidence: "separate finding" };
  const initial = { ...findings, findings: [...findings.findings, second] };
  const remaining = { ...findings, findings: [second] };
  const { flow, root, calls } = fixture(t, [initial, remaining], (prompt) => {
    if (!prompt.includes("QA1")) return done;
    writeFileSync(join(root, "approved-repair.txt"), "QA1 repaired");
    return {
      status: "blocked",
      summary: "The approved issue is fixed. The unapproved case still fails the suite.",
      evidence: ["QA1 passed its targeted check"],
    };
  });
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  assert.equal(await flow.run("quality"), "await-fixes");
  flow.approveFixes("quality", ["QA1"]);
  assert.equal(await flow.run("quality"), "await-fixes");
  assert.equal(flow.state.repair.status, "blocked");
  assert.equal(flow.state.fixes, 1);
  assert.deepEqual(flow.state.review.findings.map(({ id }) => id), ["QA2"]);
  assert.match(calls.at(-1).prompt, /QA1/);
  assert.match(calls.at(-1).prompt, /QA2/);
});

test("development verification cannot auto-dispatch a repair", async (t) => {
  const { flow, calls } = fixture(t, [], () => done, findings);
  await approveDevelopment(flow);
  assert.equal(await flow.run("development"), "await-dev-fixes");
  assert.equal(calls.length, 4);
  flow.approveFixes("development");
  assert.equal(await flow.run("development"), "await-dev-fixes");
  assert.equal(calls.length, 6);
});

test("regression uses current-revision evidence and leaves confirmed remaining findings pending", async (t) => {
  const items = ["one", "two", "three"].map(id => ({ ...findings.findings[0], id }));
  const remaining = { ...pass, findings: items.slice(1) };
  const { flow, calls } = fixture(t, [{ ...findings, findings: items }, remaining]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  await flow.run("quality");
  flow.approveFixes("quality", ["one"]);
  const evidence = join(flow.dir, "quality-gate", "regression-evidence-" + flow.snapshot() + ".md");
  writeFileSync(evidence, "Current browser observations");
  writeFileSync(join(flow.dir, "quality-gate", "regression-evidence-stale.md"), "Obsolete observations");
  assert.equal(await flow.run("quality"), "await-fixes");
  assert.match(calls.at(-1).prompt, /Current browser observations/);
  assert.doesNotMatch(calls.at(-1).prompt, /Obsolete observations/);
  assert.deepEqual(flow.state.review.findings, items.slice(1));
  assert.equal(flow.state.review.status, "findings");
  assert.equal(flow.state.fixProposal.approvedIds, undefined);
  assert.equal(flow.state.fixes, 1);
});

test("a material gap alongside actionable findings takes precedence over repair approval", async (t) => {
  const gap = "Missing runtime evidence for the changed API";
  const { flow } = fixture(t, [{ ...findings, gaps: [gap] }]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  assert.equal(await flow.run("quality"), "needs-human");
  assert.match(flow.state.message, /Missing runtime evidence/);
  assert.equal(flow.state.fixProposal, undefined);
});

test("invalid finding IDs leave an inspectable verdict and a retryable checkpoint", async (t) => {
  const invalid = { ...findings, findings: [...findings.findings, ...findings.findings] };
  const { flow } = fixture(t, [invalid, findings]);
  await approveDevelopment(flow);
  await flow.run("development");
  flow.approveUI();
  await assert.rejects(flow.run("quality"), /duplicate finding ID.*QA1/i);
  const dir = join(flow.dir, "quality-gate");
  const rejected = readdirSync(dir).find(name => name.startsWith("rejected-"));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, rejected), "utf8")).output, invalid);
  assert.equal(flow.state.next, "branch-breaker");
  assert.equal(await flow.run("quality"), "await-fixes");
});

test("checkpoints created before approval gates pause before any remaining writes", async (t) => {
  const { flow, root, calls, providers } = fixture(t, [findings]);
  await flow.run("development");
  flow.state.next = "implement";
  flow.save();
  const resumed = new Workflow(root, "feature", undefined, undefined, providers);
  assert.equal(await resumed.run("development"), "await-plan");
  assert.equal(calls.length, 1);
  resumed.approvePlan();
  resumed.approveTasks();
  assert.equal(await resumed.run("development"), "await-ui");
  resumed.approveUI();
  assert.equal(await resumed.run("quality"), "await-fixes");
  resumed.state.next = "fix";
  delete resumed.state.fixProposal;
  resumed.save();
  assert.equal(await resumed.run("quality"), "await-fixes");
  assert.equal(calls.length, 5);
});

test("checking off an approved task keeps the next worker running and preserves the evidence gate", async (t) => {
  const checklist = { ...plan, tasks: ["First\n- [ ] Guard passes", "Second"] };
  let taskFile;
  const { flow } = fixture(t, [], () => {
    writeFileSync(taskFile, readFileSync(taskFile, "utf8").replace("- [ ] Guard", "- [x] Guard"));
    return done;
  }, pass, checklist);
  await approveDevelopment(flow);
  taskFile = join(flow.dir, "tasks.md");
  assert.equal(await flow.run("development"), "await-ui");
  assert.equal(flow.state.task, 2);
  assert.match(readFileSync(taskFile, "utf8"), /- \[x\] Guard passes/);
});

test("changing the approved text during the final worker blocks completion", async (t) => {
  const checklist = { ...plan, tasks: ["Only task\n- [ ] Guard passes"] };
  let taskFile;
  const { flow } = fixture(t, [], () => {
    writeFileSync(taskFile, "1. Only task\n- [x] Guard optional\n");
    return done;
  }, pass, checklist);
  await approveDevelopment(flow);
  taskFile = join(flow.dir, "tasks.md");
  await assert.rejects(flow.run("development"), /changed/);
  assert.equal(flow.state.task, 0);
});

test("progress ticks cannot change fenced examples, future tasks, or the draft before approval", async (t) => {
  const planned = { ...plan, tasks: ["First\n- [ ] Ready\n```md\n- [ ] Example\n```", "Second\n- [ ] Later"] };
  const { flow } = fixture(t, [], () => done, pass, planned);
  await flow.run("development");
  const file = join(flow.dir, "tasks.md");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace("[ ] Ready", "[x] Ready"));
  assert.throws(() => flow.approvePlan(), /changed/);
  writeFileSync(file, original);
  flow.approvePlan();
  flow.approveTasks();
  for (const item of ["Example", "Later"]) {
    writeFileSync(file, original.replace(`[ ] ${item}`, `[X] ${item}`));
    await assert.rejects(flow.run("development"), /changed/);
    assert.equal(flow.state.task, 0);
  }
});

test("TLC 5.1 slice checkboxes can be completed in numbered task headings", async (t) => {
  const planned = { ...plan, tasks: ["- [ ] **S1** Double the input", "[ ] **S2** Test negative numbers"] };
  let taskFile;
  const { flow } = fixture(t, [], () => {
    const text = readFileSync(taskFile, "utf8");
    writeFileSync(taskFile, text.replace("[ ]", "[x]"));
    return done;
  }, pass, planned);
  await approveDevelopment(flow);
  taskFile = join(flow.dir, "tasks.md");
  assert.equal(await flow.run("development"), "await-ui");
  assert.equal(readFileSync(taskFile, "utf8"), "1. - [x] **S1** Double the input\n2. [x] **S2** Test negative numbers\n");
});
