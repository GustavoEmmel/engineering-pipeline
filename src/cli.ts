import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  config,
  home,
  skillDir,
  skillLock,
  skillNames,
  tool,
} from "./config.js";
import { claudeEnv, claudeRun, codexRun, profileDir } from "./providers.js";
import { modelHistory, writeModelAudit } from "./audit.js";
import { Workflow, git, featureDirectory } from "./workflow.js";
import { progressLine } from "./progress.js";

const usage = `engineering-pipeline doctor [--live]
engineering-pipeline login [claude|codex]
engineering-pipeline start-development FEATURE "request" [--base REF]
engineering-pipeline start-development FEATURE [--note "clarification"]
engineering-pipeline start-development FEATURE --approve-plan
engineering-pipeline start-development FEATURE --approve-tasks
engineering-pipeline start-development FEATURE --approve-fixes [--finding ID ...]
engineering-pipeline quality-gate FEATURE [--approve-ui] [--note "accepted changes"]
engineering-pipeline quality-gate FEATURE --approve-fixes [--finding ID ...]
engineering-pipeline quality-gate FEATURE --approve-final
engineering-pipeline models FEATURE
engineering-pipeline status FEATURE`;
function show(flow: Workflow) {
  const s = flow.state;
  if (s.next === "await-final" || s.next === "approved") flow.checkRevision();
  const awaitingFixes = s.next === "await-fixes" || s.next === "await-dev-fixes";
  if (awaitingFixes) flow.checkFixProposal();
  console.log(s.next + " · " + flow.id);
  if (s.next === "needs-human" && s.waitingAt) console.log("Blocked stage · " + s.waitingAt);
  if (s.message) console.log(s.message);
  console.log("Artifacts: " + flow.dir);
  if (s.next === "needs-human")
    console.log("Next step · Provide the missing evidence, clarification or decision described above.");
  if (s.next === "await-plan") {
    console.log("Review spec.md, acceptance-criteria.md, design.md, and implementation-contract.md. Continue with explicit plan approval.");
    if (s.plan?.summary) console.log(progressLine(s.plan.summary));
  }
  if (s.next === "await-tasks")
    console.log("Review tasks.md and explicitly approve the task list before implementation.");
  if (awaitingFixes) {
    for (const { id, severity, expected, actual, evidence } of s.review?.findings ?? []) {
      console.log(progressLine(`${id} · ${severity} · ${actual} (expected ${expected})`));
      console.log(progressLine(`  Evidence · ${evidence}`));
    }
    if (s.next === "await-fixes") {
      console.log("Reply with finding IDs, all, or none to leave them pending.");
      console.log("Repair question · Which findings would you like to fix, if any?");
    } else {
      console.log("Next step · Choose which findings to repair by ID, approve all, or leave repairs pending.");
    }
  }
  if (s.next === "await-ui")
    console.log(
      "Validate the product/UI, then invoke /quality-gate " +
        flow.id +
        " with your approval.",
    );
  if (s.next === "await-final")
    console.log(
      "Review quality-gate/final-report.json and the stage reports before final approval.",
    );
}
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "approve-plan": { type: "boolean" },
      "approve-tasks": { type: "boolean" },
      "approve-fixes": { type: "boolean" },
      "approve-ui": { type: "boolean" },
      "approve-final": { type: "boolean" },
      live: { type: "boolean" },
      note: { type: "string" },
      base: { type: "string" },
      finding: { type: "string", multiple: true },
    },
  });
  const [cmd, id, ...rest] = positionals;
  if (!cmd || cmd === "help" || values.help) {
    console.log(usage);
    return;
  }
  if (cmd === "login") {
    if (!id || id === "claude") {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      const run = spawnSync(tool("claude"), ["auth", "login", "--claudeai"], {
        env: claudeEnv(),
        stdio: "inherit",
      });
      process.exitCode = run.status ?? 1;
    } else if (id === "codex") {
      const run = spawnSync(tool("codex"), ["login"], { stdio: "inherit" });
      process.exitCode = run.status ?? 1;
    } else throw Error(usage);
    return;
  }
  if (cmd === "doctor") {
    const cfg = config(),
      lock = skillLock();
    console.log("Model settings: " + join(home, "pipeline.yaml"));
    for (const [role, pin] of Object.entries(cfg.models))
      console.log(role + " · " + pin.model + " · " + pin.effort);
    for (const name of skillNames) {
      const md = readFileSync(join(skillDir(name, lock), "SKILL.md"), "utf8");
      console.log(
        name +
          " · " +
          (md.match(/^\s*version:\s*["']?([\d.]+)/m)?.[1] || "unversioned") +
          " · " +
          lock[name].commit.slice(0, 12),
      );
    }
    for (const app of ["claude", "codex"])
      console.log(
        execFileSync(tool(app), ["--version"], { encoding: "utf8" }).trim(),
      );
    const auth = spawnSync(tool("claude"), ["auth", "status"], {
      env: claudeEnv(),
      encoding: "utf8",
    });
    const info = JSON.parse(auth.stdout || "{}");
    console.log(
      "Claude authentication: " +
        (info.loggedIn
          ? [info.authMethod, info.subscriptionType].filter(Boolean).join(" / ")
          : "sign-in required"),
    );
    const codex = spawnSync(tool("codex"), ["login", "status"], {
      encoding: "utf8",
    });
    console.log((codex.stdout + codex.stderr).trim());
    if (values.live) {
      const scratch = mkdtempSync(join(tmpdir(), "pipeline-doctor-"));
      const shape = z.strictObject({ ready: z.boolean() });
      try {
        for (const [role, pin] of Object.entries(cfg.models)) {
          const prompt =
            "Local installation check. Return ready=true. Do not use any workspace files.";
          const result =
            role === "reviewer"
              ? await codexRun(pin, scratch, prompt, shape)
              : await claudeRun(pin, scratch, prompt, shape, false);
          if (!result.ready) throw Error(role + " probe failed");
          console.log(role + " live probe passed");
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    return;
  }
  if (
    !id ||
    !["start-development", "quality-gate", "status", "models"].includes(cmd)
  )
    throw Error(usage);
  const devApproval = values["approve-plan"] || values["approve-tasks"];
  const qualityApproval = values["approve-ui"] || values["approve-final"];
  const fixApproval = values["approve-fixes"];
  const approvals = ["approve-plan", "approve-tasks", "approve-fixes", "approve-ui", "approve-final"] as const;
  if (
    approvals.filter((arg) => values[arg]).length > 1 ||
    (cmd !== "start-development" && (devApproval || rest.length || values.base)) ||
    (cmd !== "quality-gate" && qualityApproval) ||
    (fixApproval && cmd !== "quality-gate" && cmd !== "start-development") ||
    (values.finding && !fixApproval) ||
    (values.note && (cmd === "start-development" ? devApproval || fixApproval : !values["approve-ui"])) ||
    ((devApproval || fixApproval) && (rest.length || values.base))
  )
    throw Error(usage);
  if (cmd === "models") {
    const project = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    });
    const dir = featureDirectory(
      realpathSync(
        project.status === 0 ? project.stdout.trim() : process.cwd(),
      ),
      id,
    );
    const rows = modelHistory(dir);
    if (rows.length) {
      if (!existsSync(join(dir, "model-audit.md"))) writeModelAudit(dir);
      console.table(rows.map(({ file, ...row }) => row));
      console.log("Audit file: " + join(dir, "model-audit.md"));
    } else console.log("No provider audit records for this feature yet.");
    console.log("Provider evidence: " + join(dir, "quality-gate", "models"));
    return;
  }
  const root = realpathSync(git(process.cwd(), "rev-parse", "--show-toplevel"));
  const flow = new Workflow(root, id, rest.join(" ") || undefined, values.base);
  if (cmd === "start-development") {
    if (values.note) flow.clarify(values.note);
    if (values["approve-plan"]) flow.approvePlan();
    if (values["approve-tasks"]) flow.approveTasks();
    if (fixApproval) flow.approveFixes("development", values.finding);
    await flow.run("development");
  } else if (cmd === "quality-gate") {
    if (values["approve-final"]) flow.approveFinal();
    else {
      if (values["approve-ui"]) flow.approveUI(values.note);
      if (fixApproval) flow.approveFixes("quality", values.finding);
      await flow.run("quality");
    }
  }
  show(flow);
  if (flow.state.next === "needs-human") process.exitCode = 2;
}
main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    if (["start-development", "quality-gate"].includes(process.argv[2]))
      console.log("Pipeline exited with code " + (process.exitCode ?? 0));
  });
