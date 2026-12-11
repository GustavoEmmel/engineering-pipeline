import { StateGraph, Annotation, START, END } from "@langchain/langgraph";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  realpathSync,
  lstatSync,
  readlinkSync,
} from "node:fs";
import { join, resolve, relative, dirname } from "node:path";
import { z } from "zod";
import {
  config,
  skillDir,
  skillLock,
  type Skill,
  type Role,
} from "./config.js";
import { auditAttempt, modelHistory } from "./audit.js";
import { claudeRun, codexRun } from "./providers.js";
import { progressLine } from "./progress.js";

const developmentRules = readFileSync(
  new URL("../development-rules.md", import.meta.url),
  "utf8",
).trim();

export const planSchema = z.strictObject({
  status: z.enum(["ready", "blocked"]),
  summary: z.string(),
  spec: z.string(),
  design: z.string(),
  acceptance: z.string(),
  contract: z.string(),
  tasks: z.array(z.string()),
  qaFocus: z.array(
    z.enum([
      "UX and accessibility",
      "data integrity",
      "performance and resilience",
    ]),
  ),
});
const workSchema = z.strictObject({
  status: z.enum(["done", "blocked", "disputed"]),
  summary: z.string(),
  evidence: z.array(z.string()),
});
const finding = z.strictObject({
  id: z.string(),
  severity: z.enum(["P0", "P1", "P2", "P3"]),
  requirement: z.string(),
  expected: z.string(),
  actual: z.string(),
  evidence: z.string(),
});
export const reviewSchema = z.strictObject({
  status: z.enum(["pass", "findings", "blocked"]),
  summary: z.string(),
  evidence: z.array(z.string()),
  findings: z.array(finding),
  gaps: z.array(z.string()),
});
type Plan = z.infer<typeof planSchema>;
type Review = z.infer<typeof reviewSchema>;
const stages = [
  "plan",
  "implement",
  "verify",
  "dev-fix",
  "branch-breaker",
  "fix",
  "regression",
  "the-judge",
] as const;
type Stage = (typeof stages)[number];
type Phase = "development" | "quality";
type Next =
  | Stage
  | "await-plan"
  | "await-tasks"
  | "await-dev-fixes"
  | "await-fixes"
  | "await-ui"
  | "await-final"
  | "approved"
  | "needs-human";
type Lock = ReturnType<typeof skillLock>;
export type Providers = { claude: typeof claudeRun; codex: typeof codexRun };
const realProviders: Providers = { claude: claudeRun, codex: codexRun };

export function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
function atomic(file: string, contents: string) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + "." + randomUUID();
  writeFileSync(temp, contents, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}
function json(file: string, value: unknown) {
  atomic(file, JSON.stringify(value, null, 2) + "\n");
}
const textFile = (path: string) => readFileSync(path, "utf8");
const documents = {
  spec: "spec.md",
  design: "design.md",
  acceptance: "acceptance-criteria.md",
  contract: "implementation-contract.md",
} as const;
const taskList = (tasks: string[]) =>
  tasks.map((task, index) => `${index + 1}. ${task}`).join("\n") + "\n";

// A checked item records execution evidence. All approved wording, examples and future tasks stay exact.
function matchesTaskList(tasks: string[], actual: string, activeTask?: number) {
  const expected = taskList(tasks);
  if (actual === expected) return true;
  if (activeTask === undefined) return false;

  const approved = expected.split("\n");
  const current = actual.split("\n");
  if (current.length !== approved.length) return false;
  const allowedLines = taskList(tasks.slice(0, activeTask + 1)).split("\n").length - 1;
  let fence = "";
  return approved.every((line, index) => {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const [, marks, rest] = delimiter;
      if (!fence) fence = marks;
      else if (marks.startsWith(fence) && !rest.trim()) fence = "";
    }
    if (line === current[index]) return true;
    if (fence || index >= allowedLines) return false;
    // taskList() numbers each slice, including ones that already start with a Markdown bullet.
    const checkbox = /^(\d+\. (?:[-*+][ \t]+)?| {0,3}[-*+][ \t]+)\[[xX]\](?=[ \t])/;
    return current[index].replace(checkbox, "$1[ ]") === line;
  });
}

export interface State {
  version: 1;
  branch: string;
  base: string;
  brief: string;
  next: Next;
  task: number;
  devFixes: number;
  fixes: number;
  skills: Lock;
  plan?: Plan;
  planApproval?: string;
  taskApproval?: string;
  planLocked?: boolean;
  review?: Review;
  fixProposal?: { revision: string; approvedIds?: string[] };
  repair?: z.infer<typeof workSchema>;
  proof: string[];
  notes: string;
  digest?: string;
  seq: number;
  message: string;
  waitingAt?: Stage;
}
export function featureDirectory(root: string, id: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id))
    throw Error("Feature ID must use lowercase letters, digits and hyphens.");

  // Refuse redirected artifact directories in the target project.
  for (const folder of [
    ".specs",
    ".specs/features",
    ".specs/features/" + id,
    ".specs/features/" + id + "/quality-gate",
  ]) {
    const p = join(root, folder);
    if (existsSync(p) && realpathSync(p) !== p)
      throw Error("Unexpected symlink: " + p);
  }
  return join(root, ".specs/features", id);
}
export class Workflow {
  readonly dir: string;
  readonly stateFile: string;
  readonly settings = config();
  state: State;
  constructor(
    readonly root: string,
    readonly id: string,
    brief?: string,
    base?: string,
    readonly providers = realProviders,
  ) {
    this.dir = featureDirectory(root, id);
    this.stateFile = resolve(
      root,
      git(
        root,
        "rev-parse",
        "--git-path",
        "engineering-pipeline/" + id + ".json",
      ),
    );
    const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
    if (existsSync(this.stateFile)) {
      this.state = JSON.parse(textFile(this.stateFile));
      if (this.state.branch !== branch)
        throw Error("Feature belongs to branch " + this.state.branch);
      if (base || (brief && brief !== this.state.brief))
        throw Error("Existing feature. Use --note to supply clarifications.");
    } else {
      if (!brief?.trim())
        throw Error(
          "Start a new feature with an ID and a feature description.",
        );
      if (existsSync(this.dir))
        throw Error(
          "Feature directory already exists. Choose another ID to preserve its artifacts.",
        );
      let defaultBase = "HEAD";
      if (!base) {
        try {
          const upstream = git(
            root,
            "symbolic-ref",
            "--quiet",
            "refs/remotes/origin/HEAD",
          );
          defaultBase = git(root, "merge-base", "HEAD", upstream);
        } catch {
          /* A local-only repository starts at its current commit. */
        }
      }
      const rev = git(
        root,
        "rev-parse",
        "--verify",
        "--end-of-options",
        (base || defaultBase) + "^{commit}",
      );
      this.state = {
        version: 1,
        branch,
        base: rev,
        brief,
        next: "plan",
        task: 0,
        devFixes: 0,
        fixes: 0,
        skills: skillLock(),
        proof: [],
        notes: "",
        seq: 0,
        message: "",
      };
      mkdirSync(this.dir, { recursive: true });
      this.save();
    }
  }
  save() {
    json(this.stateFile, this.state);
  }
  snapshot(): string {
    // Include tracked edits, committed changes, and the contents and modes of untracked files.
    const excluded = ":(exclude)" + relative(this.root, this.dir) + "/**";
    const digest = createHash("sha256");
    digest.update(
      execFileSync(
        "git",
        [
          "-C",
          this.root,
          "diff",
          "--no-ext-diff",
          "--binary",
          this.state.base,
          "--",
          ".",
          excluded,
        ],
        { maxBuffer: 128 * 1024 * 1024 },
      ),
    );
    const names = git(
      this.root,
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      excluded,
    )
      .split("\0")
      .filter(Boolean)
      .sort();
    for (const name of names) {
      const path = join(this.root, name),
        stat = lstatSync(path);
      digest.update(JSON.stringify([name, stat.mode]));
      if (stat.isFile()) digest.update(readFileSync(path));
      else if (stat.isSymbolicLink()) digest.update(readlinkSync(path));
      else throw Error("Unsupported untracked entry: " + name);
    }
    if (this.state.plan) digest.update(this.context());
    return digest.digest("hex");
  }
  context(): string {
    const context: Record<string, string> = {};
    for (const [key, file] of Object.entries(documents))
      context[key] = textFile(join(this.dir, file));
    if (
      this.state.plan &&
      hash(context.contract) !== hash(this.state.plan.contract + "\n")
    ) {
      throw Error(
        "The implementation contract changed. Restore the original contract before resuming.",
      );
    }
    return JSON.stringify({ ...context, humanNotes: this.state.notes });
  }
  report(stage: string, data: unknown) {
    json(
      join(
        this.dir,
        "quality-gate",
        String(++this.state.seq).padStart(3, "0") + "-" + stage + ".json",
      ),
      data,
    );
  }
  planRevision(activeTask?: number) {
    const plan = this.state.plan;
    if (!plan) throw Error("No plan is ready for approval.");
    const files = Object.entries(documents) as [keyof typeof documents, string][];
    if (
      files.some(([key, file]) => textFile(join(this.dir, file)) !== plan[key] + "\n") ||
      !matchesTaskList(plan.tasks, textFile(join(this.dir, "tasks.md")), activeTask)
    )
      throw Error(
        "The plan or task files changed. Show the differences to the user and ask how to proceed.",
      );
    return hash(JSON.stringify(plan));
  }
  approvePlan() {
    const s = this.state;
    if (s.next !== "await-plan")
      throw Error("The workflow is not waiting for plan approval.");
    s.planApproval = this.planRevision();
    this.report("plan-approved", { at: new Date().toISOString(), revision: s.planApproval });
    s.next = "await-tasks";
    this.save();
  }
  approveTasks() {
    const s = this.state;
    if (s.next !== "await-tasks")
      throw Error("Approve the plan before approving the task list.");
    const revision = this.planRevision();
    if (s.planApproval !== revision)
      throw Error("The approved plan changed. Review the current plan first.");
    s.taskApproval = revision;
    this.report("tasks-approved", { at: new Date().toISOString(), revision });
    s.next = "implement";
    this.save();
  }
  proposeFixes(phase: Phase) {
    this.state.fixProposal = { revision: this.snapshot() };
    this.state.next = phase === "quality" ? "await-fixes" : "await-dev-fixes";
  }
  checkFixProposal() {
    const proposal = this.state.fixProposal;
    if (!proposal || proposal.revision !== this.snapshot())
      throw Error("The reviewed files changed. Run a fresh review before approving or applying fixes.");
    return proposal;
  }
  approveFixes(phase: Phase, selected: string[] = []) {
    const s = this.state;
    if (
      s.next !== (phase === "quality" ? "await-fixes" : "await-dev-fixes") ||
      s.review?.status !== "findings"
    )
      throw Error("This phase is not waiting for repair approval.");
    const proposal = this.checkFixProposal();
    const ids = s.review.findings.map((finding) => finding.id);
    const approvedIds = selected.length ? [...new Set(selected)] : ids;
    const unknown = approvedIds.filter((id) => !ids.includes(id));
    if (unknown.length) throw Error("Unknown finding IDs: " + unknown.join(", "));
    proposal.approvedIds = approvedIds;
    this.report("fixes-approved", {
      at: new Date().toISOString(),
      phase,
      revision: proposal.revision,
      findings: approvedIds,
    });
    s.next = phase === "quality" ? "fix" : "dev-fix";
    this.save();
  }
  approveUI(notes?: string) {
    if (
      ![
        "await-ui",
        "await-final",
        "approved",
        "needs-human",
        "branch-breaker",
        "await-fixes",
        "fix",
        "regression",
        "the-judge",
      ].includes(this.state.next) ||
      (this.state.next === "needs-human" && !this.state.digest)
    )
      throw Error("Development must pass verification first.");
    if (notes) this.state.notes = notes;
    this.state.digest = this.snapshot();
    const approval = {
      at: new Date().toISOString(),
      revision: this.state.digest,
      notes: this.state.notes,
      base: this.state.base,
    };
    json(join(this.dir, "human-approval.json"), approval);
    this.report("ui-approved", approval);
    Object.assign(this.state, {
      next: "branch-breaker",
      fixes: 0,
      review: undefined,
      fixProposal: undefined,
      repair: undefined,
      message: "",
    });
    this.save();
  }
  approveFinal() {
    if (this.state.next !== "await-final")
      throw Error("Both quality reviews must pass first.");
    this.checkRevision();
    const approval = {
      at: new Date().toISOString(),
      revision: this.state.digest,
    };
    this.report("final-approved", approval);
    this.state.next = "approved";
    this.save();
  }
  checkRevision() {
    if (this.state.digest !== this.snapshot())
      throw Error(
        "Reviewed files changed. Confirm the updated UI and scope with --approve-ui to restart review.",
      );
  }
  clarify(note: string) {
    const s = this.state;
    if (s.digest)
      throw Error("Use --approve-ui --note for a revised quality scope.");
    if (s.next === "await-plan" || s.next === "await-tasks") {
      if (s.planLocked)
        throw Error("Implementation already started. Use a new feature to replace its plan.");
      s.next = "plan";
      s.planApproval = undefined;
      s.taskApproval = undefined;
    } else if (
      s.next === "await-dev-fixes" ||
      s.next === "dev-fix" ||
      (s.next === "needs-human" && s.waitingAt === "dev-fix")
    ) {
      s.next = "verify";
      s.review = undefined;
      s.fixProposal = undefined;
    } else if (s.next === "needs-human" && s.waitingAt) {
      s.next = s.waitingAt;
      s.devFixes = 0;
    }
    s.notes += "\n" + note;
    s.waitingAt = undefined;
    s.message = "";
    this.save();
  }
  stop(stage: Stage, reason: string) {
    this.state.message = reason;
    this.state.waitingAt = stage;
    this.state.next = "needs-human";
  }
  async advance(
    stage: Stage,
    handoff: { scope: string; base: string; previous: string },
  ) {
    const s = this.state;
    const reviewing = ["branch-breaker", "regression", "the-judge"].includes(
      stage,
    );
    const writing = ["implement", "dev-fix", "fix"].includes(stage);
    const role: Role = reviewing
      ? "reviewer"
      : writing
        ? "developer"
        : "architect";
    const pin = this.settings.models[role];
    const skill: Skill = reviewing
      ? stage === "the-judge"
        ? "the-judge"
        : "branch-breaker"
      : "tlc-spec-driven";
    const bundle = skillDir(skill, s.skills);
    const skillPrompt =
      developmentRules + "\n\nRead " +
      join(bundle, "SKILL.md") +
      " and its relevant references. Apply its method within this assignment.";
    const meta = {
      stage,
      ...pin,
      skill,
      skillCommit: s.skills[skill].commit,
      at: new Date().toISOString(),
    };
    const label =
      stage === "implement" ? `${stage} ${s.task + 1}/${s.plan!.tasks.length}` : stage;
    console.log(`Starting ${label} · ${pin.model} · ${pin.effort}`);
    let output: Plan | Review | z.infer<typeof workSchema>;
    if (reviewing || stage === "fix") this.checkRevision();
    const observe = auditAttempt(this.dir, stage, pin);
    if (stage === "plan") {
      const p = await this.providers.claude(
        pin,
        this.root,
        skillPrompt +
          "\nSpecify, design and plan ordered, independently executable work batches. Include acceptance IDs, project rules, tests, UI and architectural decisions. In the contract and relevant tasks, name the existing code to reuse or extend, the backend query and shared UI components where applicable, and how to verify those choices. Select specialist QA tracks in qaFocus only for material risks beyond general functional QA. Use an empty array for routine changes. Keep small-feature plans compact. Return markdown in the respective fields. Leave commits and publication to the user. If a product decision is required, return blocked with the actual question.\nFeature: " +
          s.brief +
          "\nHuman clarifications: " +
          s.notes,
        planSchema,
        false,
        bundle,
        false,
        observe,
      );
      output = p;
      if (p.status === "blocked") this.stop(stage, p.summary);
      else {
        if (
          !p.tasks.length ||
          [
            ...Object.keys(documents).map(
              (k) => p[k as keyof typeof documents],
            ),
            ...p.tasks,
          ].some((x) => !x.trim())
        )
          throw Error("Incomplete implementation contract or task plan.");
        for (const [key, file] of Object.entries(documents))
          atomic(join(this.dir, file), p[key as keyof typeof documents] + "\n");
        atomic(join(this.dir, "tasks.md"), taskList(p.tasks));
        s.plan = p;
        s.next = "await-plan";
      }
    } else if (writing) {
      let task: string;
      let partialRepair = false;
      let repairBase: string | undefined;
      if (stage === "implement") {
        const revision = this.planRevision(s.task);
        if (s.planApproval !== revision || s.taskApproval !== revision)
          throw Error("Approve the plan and tasks before implementation.");
        task = s.plan!.tasks[s.task] +
          "\nIn tasks.md you may tick verified checklist items for this batch. Keep the approved wording and future tasks intact. Return the evidence for each completed check.";
      } else {
        const proposal = this.checkFixProposal();
        const review = s.review!;
        const findings = review.findings.filter(({ id }) =>
          proposal.approvedIds?.includes(id),
        );
        if (!findings.length) throw Error("Approve the findings before applying fixes.");
        partialRepair = findings.length < review.findings.length;
        repairBase = proposal.revision;
        task = JSON.stringify({ ...review, findings });
        if (partialRepair)
          task += "\nThis is a partial repair. The full feature can still have failures from findings outside this assignment. Leave them pending and report them separately. Return done when you have evidence that the approved repairs work, even if the full suite still fails only for known out-of-scope findings. Report blockers for approved work or unexpected failures. A separate review checks the full revision and all outstanding findings.";
      }
      const p = await this.providers.claude(
        pin,
        this.root,
        skillPrompt +
          "\nImplement only this assigned batch or the explicitly approved findings in the assignment. Inspect current code first in case a previous attempt was interrupted. Use the original implementation contract. Preserve unrelated edits, the spec, and tests. Execute applicable tests. Return evidence or the blocking issue. Dispute an incorrect finding with evidence.\nContract and accepted requirements: " +
          handoff.scope +
          "\nAssignment: " +
          task,
        workSchema,
        true,
        bundle,
        false,
        observe,
      );
      output = p;
      if (stage === "implement") this.planRevision(s.task);
      else this.context();
      if (
        !p.summary.trim() ||
        (p.status !== "blocked" && !p.evidence.some((v) => v.trim()))
      )
        throw Error("Missing worker evidence.");
      const repairedRevision = repairBase === undefined ? undefined : this.snapshot();
      if (stage === "fix") s.digest = repairedRevision;
      if (stage !== "implement") s.fixProposal = undefined;
      // Let the independent reviewer assess the edits, including any still-pending findings.
      const recheckPartial = partialRepair && repairedRevision !== repairBase;
      if (
        (p.status === "blocked" && !recheckPartial) ||
        (p.status === "disputed" && stage === "implement")
      )
        this.stop(stage, p.summary);
      else {
        s.proof.push(stage + ": " + p.summary + "\n" + p.evidence.join("\n"));
        atomic(join(this.dir, "proofs.md"), s.proof.join("\n\n") + "\n");
        if (stage === "implement")
          s.next = ++s.task < s.plan!.tasks.length ? "implement" : "verify";
        else if (stage === "dev-fix") {
          s.devFixes++;
          s.next = "verify";
          s.repair = p;
        } else {
          s.fixes++;
          s.repair = p;
          s.next = "regression";
        }
      }
    } else {
      const scope =
        "Compare the actual checkout, including staged, unstaged and untracked work, to Git base " +
        handoff.base +
        ". Ignore orchestration artifacts under " +
        this.dir +
        ". Read only the accepted inputs and relevant code, never prior agent conversations.\nAccepted inputs: " +
        handoff.scope;
      const previous = handoff.previous;
      const assignment =
        stage === "verify"
          ? "Independently verify the implementation against the spec, tests and work evidence.\n" +
            s.proof.join("\n")
          : stage === "the-judge"
            ? "Conduct a fresh local pre-PR code review against the accepted spec. Produce the evidence-first verdict locally. Skip GitHub posting and PR-only steps."
            : stage === "regression"
              ? "Run a targeted Branch Breaker regression for the repair, the prior findings and the affected behavior. Keep the IDs of outstanding findings. Record resolved findings in evidence. The verdict covers all remaining findings, including ones the user left pending. Use scratch for test output. Security checks are defensive static code review only."
              : "Run Branch Breaker functional QA and UX checks on applicable surfaces. Use the scratch workspace for test output. Security checks are defensive static code review only.";
      const prompt =
        skillPrompt +
        "\n" +
        assignment +
        "\n" +
        scope +
        previous +
        "\nCheck changed code against the standing development rules. Give every finding a unique ID, requirement, expected behavior, actual behavior and concrete evidence. Use gaps only for material checks that still lack evidence after considering the accepted inputs. With any such gap return blocked and retain independently evidenced findings. Otherwise return findings for open issues, or pass with concrete evidence if none remain. Use empty arrays when there are no findings or gaps.";
      let p = reviewing
        ? await this.providers.codex(
            pin,
            this.root,
            prompt,
            reviewSchema,
            observe,
          )
        : await this.providers.claude(
            pin,
            this.root,
            prompt,
            reviewSchema,
            false,
            bundle,
            true,
            observe,
          );
      p = this.checkedReview(stage, p);
      if (stage === "branch-breaker" && s.plan?.qaFocus?.length) {
        const parts: [string, Review][] = [["functional", p]];
        for (const focus of new Set(s.plan.qaFocus)) {
          console.log(`Starting ${stage} / ${focus} · ${pin.model} · ${pin.effort}`);
          const specialist = await this.providers.codex(
            pin,
            this.root,
            prompt +
              "\nIndependent specialist assignment: " +
              focus +
              ". Review only this risk and its applicable evidence.",
            reviewSchema,
            auditAttempt(this.dir, stage + " / " + focus, pin),
          );
          parts.push([focus, this.checkedReview(stage, specialist, focus)]);
        }
        const gaps = parts.flatMap(([name, r]) =>
          r.gaps.map((v) => name + ": " + v),
        );
        const findings = parts.flatMap(([name, r]) =>
          r.findings.map((f) => ({ ...f, id: name + "/" + f.id })),
        );
        p = {
          status: gaps.length
            ? "blocked"
            : findings.length
              ? "findings"
              : "pass",
          findings,
          gaps,
          evidence: parts.flatMap(([name, r]) =>
            r.evidence.map((v) => name + ": " + v),
          ),
          summary: parts.map(([name, r]) => name + ": " + r.summary).join("\n"),
        };
      }
      if (reviewing) this.checkRevision();
      output = p;
      if (p.status === "blocked") {
        const missing = p.gaps.map(progressLine).filter(Boolean);
        this.stop(stage, [p.summary, ...missing.map(gap => "Missing evidence · " + gap)].join("\n"));
      } else if (p.status === "findings") {
        const previousDispute = s.repair?.status === "disputed";
        s.review = p;
        const attempts = reviewing ? s.fixes : s.devFixes;
        if (attempts >= this.settings.max_fix_iterations || previousDispute)
          this.stop(
            stage,
            (previousDispute
              ? "A repair is disputed. Clarify the expected behavior for the next review. "
              : `The repair limit of ${attempts} rounds was reached. Decide how to proceed with the unresolved issues. `) + p.summary,
          );
        else this.proposeFixes(reviewing ? "quality" : "development");
      } else if (stage === "verify") s.next = "await-ui";
      else if (stage === "the-judge") {
        s.next = "await-final";
        json(join(this.dir, "quality-gate", "final-report.json"), {
          ...meta,
          revision: s.digest,
          fixes: s.fixes,
          verdict: p,
          decision: "awaiting human approval",
        });
      } else {
        s.repair = undefined;
        s.next = "the-judge";
      }
    }
    this.report(stage, { ...meta, output });
    this.save();
    console.log(`${label} · ${output.status} · ${progressLine(output.summary)}`);
  }
  private checkedReview(stage: Stage, output: Review, focus?: string): Review {
    const details = { stage, focus, revision: this.state.digest, output };
    let verdict: Review;
    try {
      verdict = reviewVerdict(output);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const file = join(this.dir, "quality-gate", "rejected-" + randomUUID() + ".json");
      json(file, { ...details, reason });
      throw Error(`Invalid ${stage} verdict: ${reason} See ${file}`, { cause: error });
    }
    if (verdict.status !== output.status) {
      const file = join(this.dir, "quality-gate", "reconciled-" + randomUUID() + ".json");
      json(file, { ...details, effectiveStatus: verdict.status });
    }
    return verdict;
  }
  async run(phase: Phase) {
    const s = this.state;
    if (phase === "development" && s.next === "implement" && !s.taskApproval) {
      s.planLocked = s.task > 0 || modelHistory(this.dir).some(({ stage }) => stage === "implement");
      s.next = s.planApproval ? "await-tasks" : "await-plan";
      this.save();
    } else if (phase === "quality" && s.next === "fix" && !s.fixProposal?.approvedIds) {
      this.checkRevision();
      this.proposeFixes(phase);
      this.save();
    } else if (phase === "development" && s.next === "dev-fix" && !s.fixProposal?.approvedIds) {
      s.next = "verify";
      this.save();
    }
    const allowed: readonly string[] =
      phase === "development" ? stages.slice(0, 4) : stages.slice(4);
    const route = () =>
      allowed.includes(this.state.next) ? (this.state.next as Stage) : END;
    type Handoff = { scope: string; base: string; previous: string };
    const data = Annotation.Root({ handoff: Annotation<Handoff>() });
    const graph = new StateGraph(data).addNode("prepare-context", () => {
      const stage = this.state.next;
      let previous = "";
      if (stage === "regression") {
        previous = "\nRevalidate every prior finding and the affected behavior, including findings that were not approved for repair. Report any still present: " +
          JSON.stringify({ findings: s.review, repair: s.repair });
        const file = join(this.dir, "quality-gate", `regression-evidence-${s.digest}.md`);
        if (existsSync(file)) {
          if (!lstatSync(file).isFile())
            throw Error("Expected a regular regression evidence file: " + file);
          previous += "\nSupplemental observations for the reviewed revision. Assess these as evidence alongside the code and your independent checks:\n" +
            textFile(file);
        }
      }
      return {
        handoff: {
          scope:
            stage === "plan" || !allowed.includes(stage) ? "" : this.context(),
          base: this.state.base,
          previous,
        },
      };
    });
    const nodes = graph.addNode(
      stages.map(
        (name): [Stage, (input: { handoff: Handoff }) => Promise<{}>] => [
          name,
          async ({ handoff }) => {
            await this.advance(name, handoff);
            return {};
          },
        ],
      ),
    );
    nodes.addEdge(START, "prepare-context");
    nodes.addConditionalEdges("prepare-context", route);
    for (const stage of stages) nodes.addEdge(stage, "prepare-context");
    await nodes.compile().invoke({}, { recursionLimit: 20000 });
    return this.state.next;
  }
}
function reviewVerdict(p: Review): Review {
  if (!p.summary.trim()) throw Error("summary is empty.");
  const ids = new Set<string>();
  for (const [index, item] of p.findings.entries()) {
    for (const [field, value] of Object.entries(item)) {
      if (!value.trim()) throw Error(`findings[${index}].${field} is empty.`);
    }
    if (ids.has(item.id.trim())) throw Error("duplicate finding ID " + item.id);
    ids.add(item.id.trim());
  }
  if (p.gaps.some(gap => !gap.trim())) throw Error("gaps contains an empty description.");
  if (p.gaps.length) return { ...p, status: "blocked" };
  if (p.status === "blocked") throw Error("blocked verdict must describe the missing evidence in gaps.");
  if (p.findings.length) return { ...p, status: "findings" };
  if (p.status === "findings") throw Error("findings verdict contains no findings.");
  if (!p.evidence.some(value => value.trim())) throw Error("pass verdict is missing evidence.");
  return p;
}
