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
import { auditAttempt } from "./audit.js";
import { claudeRun, codexRun } from "./providers.js";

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
type Next = Stage | "await-ui" | "await-final" | "approved" | "needs-human";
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
  review?: Review;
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
  approveUI(notes?: string) {
    if (
      ![
        "await-ui",
        "await-final",
        "approved",
        "needs-human",
        "branch-breaker",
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
    if (this.state.digest)
      throw Error("Use --approve-ui --note for a revised quality scope.");
    this.state.notes += "\n" + note;
    if (this.state.next === "needs-human" && this.state.waitingAt) {
      this.state.next = this.state.waitingAt;
      this.state.waitingAt = undefined;
      this.state.message = "";
      this.state.devFixes = 0;
    }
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
      "Read " +
      join(bundle, "SKILL.md") +
      " and its relevant references. Apply its method within this assignment.";
    const meta = {
      stage,
      ...pin,
      skill,
      skillCommit: s.skills[skill].commit,
      at: new Date().toISOString(),
    };
    console.error(stage + " · " + pin.model + " · " + pin.effort);
    let output: unknown;
    if (reviewing || stage === "fix") this.checkRevision();
    const observe = auditAttempt(this.dir, stage, pin);
    if (stage === "plan") {
      const p = await this.providers.claude(
        pin,
        this.root,
        skillPrompt +
          "\nSpecify, design and plan ordered, independently executable work batches. Include acceptance IDs, project rules, tests, UI and architectural decisions. Select specialist QA tracks in qaFocus only for material risks beyond general functional QA. Use an empty array for routine changes. Keep small-feature plans compact. Return markdown in the respective fields. Leave commits and publication to the user. If a product decision is required, return blocked with the actual question.\nFeature: " +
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
        atomic(
          join(this.dir, "tasks.md"),
          p.tasks.map((v, i) => i + 1 + ". " + v).join("\n") + "\n",
        );
        s.plan = p;
        s.next = "implement";
      }
    } else if (writing) {
      const task =
        stage === "implement"
          ? s.plan!.tasks[s.task]
          : JSON.stringify(s.review);
      const p = await this.providers.claude(
        pin,
        this.root,
        skillPrompt +
          "\nImplement this assigned batch or address the supplied findings. Inspect current code first in case a previous attempt was interrupted. Use the original implementation contract. Preserve unrelated edits, the spec, and tests. Execute applicable tests. Return evidence or the blocking issue. Dispute an incorrect finding with evidence.\nContract and accepted requirements: " +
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
      this.context();
      if (
        !p.summary.trim() ||
        (p.status !== "blocked" && !p.evidence.some((v) => v.trim()))
      )
        throw Error("Missing worker evidence.");
      if (stage === "fix") s.digest = this.snapshot();
      if (
        p.status === "blocked" ||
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
            : "Run Branch Breaker functional QA and UX checks on applicable surfaces. Use the scratch workspace for test output. Security checks are defensive static code review only.";
      const prompt =
        skillPrompt +
        "\n" +
        assignment +
        "\n" +
        scope +
        previous +
        "\nReturn pass only when applicable checks have evidence. Unavailable material coverage is blocked. Supply requirement, expected, actual and evidence for every finding. Use gaps only for unresolved coverage.";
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
      if (stage === "branch-breaker" && s.plan?.qaFocus?.length) {
        validateReview(p);
        const parts: [string, Review][] = [["functional", p]];
        for (const focus of new Set(s.plan.qaFocus)) {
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
          validateReview(specialist);
          parts.push([focus, specialist]);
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
      validateReview(p);
      output = p;
      if (p.status === "blocked")
        this.stop(stage, p.summary + " " + p.gaps.join(" "));
      else if (p.status === "findings") {
        const previousDispute = s.repair?.status === "disputed";
        s.review = p;
        const attempts = reviewing ? s.fixes : s.devFixes;
        if (attempts >= this.settings.max_fix_iterations || previousDispute)
          this.stop(
            stage,
            "Unresolved findings need a human decision. " + p.summary,
          );
        else s.next = reviewing ? "fix" : "dev-fix";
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
  }
  async run(phase: "development" | "quality") {
    const allowed: readonly string[] =
      phase === "development" ? stages.slice(0, 4) : stages.slice(4);
    const route = () =>
      allowed.includes(this.state.next) ? (this.state.next as Stage) : END;
    type Handoff = { scope: string; base: string; previous: string };
    const data = Annotation.Root({ handoff: Annotation<Handoff>() });
    const graph = new StateGraph(data).addNode("prepare-context", () => {
      const stage = this.state.next;
      const previous =
        stage === "regression"
          ? "\nRevalidate these findings and the affected behavior: " +
            JSON.stringify({
              findings: this.state.review,
              repair: this.state.repair,
            })
          : "";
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
function validateReview(p: Review) {
  if (
    !p.summary.trim() ||
    (p.status === "pass" &&
      (p.findings.length ||
        p.gaps.length ||
        !p.evidence.some((v) => v.trim()))) ||
    (p.status === "findings" && (!p.findings.length || p.gaps.length)) ||
    p.findings.some((f) => Object.values(f).some((v) => !v.trim())) ||
    (p.status === "blocked" && !p.gaps.some((v) => v.trim()))
  )
    throw Error("Inconsistent review verdict or missing evidence.");
}
