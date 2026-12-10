import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { claudeUsage, type ClaudeUsage, type Usage } from "./usage.js";
import type { Pin } from "./config.js";

export type ModelEvent = {
  status:
    | "requested"
    | "selected"
    | "verified"
    | "failed"
    | "rerouted"
    | "usage";
  model?: string;
  effort?: string;
  sessionId?: string;
  turnId?: string;
  usage?: unknown;
  metrics?: Usage;
  reportedModels?: string[];
  error?: string;
};
export type Observer = (event: ModelEvent) => void;
export function auditAttempt(dir: string, stage: string, pin: Pin): Observer {
  const folder = join(dir, "quality-gate", "models");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, randomUUID() + ".json");
  const startedAt = new Date().toISOString();
  const events: (ModelEvent & { at: string })[] = [];
  const record: Observer = (event) => {
    events.push({ ...event, at: new Date().toISOString() });
    const tmp = file + ".tmp";
    writeFileSync(
      tmp,
      JSON.stringify({ stage, requested: pin, startedAt, events }, null, 2) +
        "\n",
      { mode: 0o600 },
    );
    renameSync(tmp, file);
    writeModelAudit(dir);
  };
  record({ status: "requested" });
  return record;
}
export function modelHistory(dir: string) {
  const folder = join(dir, "quality-gate", "models");
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const run = JSON.parse(readFileSync(join(folder, f), "utf8")) as {
        stage: string;
        requested: Pin;
        startedAt: string;
        events: (ModelEvent & { at: string })[];
      };
      const selected = [...run.events].reverse().find((e) => e.model);
      const reportedEffort = [...run.events]
        .reverse()
        .find((e) => e.effort)?.effort;
      const last = run.events.at(-1);
      const status = [...run.events]
        .reverse()
        .find((e) => e.status !== "usage")?.status;
      const finished =
        status === "failed" || status === "verified" || status === "rerouted";
      const receipt = [...run.events].reverse().find((e) => e.usage)?.usage;
      const metrics =
        [...run.events].reverse().find((e) => e.metrics)?.metrics ??
        (receipt && typeof receipt === "object"
          ? claudeUsage(receipt as Record<string, ClaudeUsage>)
          : undefined);
      return {
        file: f,
        started: run.startedAt,
        stage: run.stage,
        status,
        seconds:
          finished && last
            ? (Date.parse(last.at) - Date.parse(run.startedAt)) / 1000
            : null,
        input: metrics?.input ?? null,
        output: metrics?.output ?? null,
        total: metrics?.total ?? null,
        usd: metrics?.usd ?? null,
        requested: run.requested.model,
        reported: selected?.model ?? "unreported",
        effort: reportedEffort ?? run.requested.effort + " (requested)",
        session:
          [...run.events].reverse().find((e) => e.sessionId)?.sessionId ?? "—",
      };
    })
    .sort((a, b) => a.started.localeCompare(b.started));
}

export function writeModelAudit(dir: string) {
  const path = join(dir, "model-audit.md");
  const rows = modelHistory(dir);
  if (!rows.length) return;
  const cell = (v: string) => v.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
  const money = (value: number | null) =>
    value === null ? "—" : "$" + value.toFixed(4);
  const duration = (value: number | null) =>
    value === null
      ? "—"
      : value < 60
        ? value.toFixed(1) + "s"
        : Math.floor(value / 60) + "m " + Math.floor(value % 60) + "s";
  const count = (value: number | null) =>
    value === null ? "—" : value.toLocaleString("en-US");
  const stageTotals: string[] = [];
  for (const stage of new Set(rows.map((r) => r.stage))) {
    const runs = rows.filter((r) => r.stage === stage && r.seconds !== null);
    const priced = runs.filter((r) => r.usd !== null);
    const metered = runs.filter((r) => r.total !== null);
    const totalUSD = priced.reduce((n, r) => n + r.usd!, 0);
    stageTotals.push(
      "| " +
        [
          cell(stage),
          String(runs.length),
          metered.length
            ? count(metered.reduce((n, r) => n + r.total!, 0))
            : "—",
          duration(
            runs.length ? runs.reduce((n, r) => n + r.seconds!, 0) : null,
          ),
          money(priced.length ? totalUSD : null),
          money(priced.length ? totalUSD / priced.length : null),
          priced.length + "/" + runs.length,
        ].join(" | ") +
        " |",
    );
  }
  const lines = [
    "# Model audit",
    "",
    "Each row is one agent invocation. Times are in UTC. Open a session link for its provider evidence.",
    "",
    "## Stage totals",
    "",
    "| Stage | Finished attempts | Observed tokens | Elapsed sum | Est. USD | Avg USD per priced attempt | Priced / finished |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...stageTotals,
    "",
    "Costs are API-equivalent USD estimates. Subscription invoices and usage credits are billed separately. A dash means unavailable. Totals sum reported values for this feature, including retries. Input includes cache reads and writes. Reasoning tokens are included in output where reported.",
    "",
    "## Usage per invocation",
    "",
    "| Started (UTC) | Stage | Input | Output | Total tokens | Elapsed | Est. USD |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (r) =>
        "| " +
        [
          r.started.slice(11, 19),
          cell(r.stage),
          count(r.input),
          count(r.output),
          count(r.total),
          duration(r.seconds),
          money(r.usd),
        ].join(" | ") +
        " |",
    ),
    "",
    "## Model verification",
    "",
    "| Started (UTC) | Agent stage | Requested model | Reported model | Effort | Result | Session evidence |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        "| " +
        [
          r.started.replace("T", " ").slice(0, 19),
          r.stage,
          r.requested,
          r.reported,
          r.effort,
          r.status ?? "unknown",
        ]
          .map(cell)
          .join(" | ") +
        " | [" +
        cell(r.session === "—" ? "Request" : r.session) +
        "](quality-gate/models/" +
        r.file +
        ") |",
    ),
    "",
    "Verified means the worker completed and its provider model checks passed. Selected means the provider confirmed startup. Requested means the launcher recorded the attempt. A failed attempt retains its earlier observations in the evidence file.",
    "",
    "Claude reports model usage by ID. Its effort is labeled requested. Codex reports the selected model and effort for the thread.",
    "",
  ];
  const temp = path + "." + randomUUID();
  writeFileSync(temp, lines.join("\n"), { mode: 0o600 });
  renameSync(temp, path);
}
