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
import type { Pin } from "./config.js";

export type ModelEvent = {
  status: "requested" | "selected" | "verified" | "failed" | "rerouted";
  model?: string;
  effort?: string;
  sessionId?: string;
  turnId?: string;
  usage?: unknown;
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
        events: ModelEvent[];
      };
      const selected = [...run.events].reverse().find((e) => e.model);
      const reportedEffort = [...run.events]
        .reverse()
        .find((e) => e.effort)?.effort;
      return {
        started: run.startedAt,
        stage: run.stage,
        status: run.events.at(-1)?.status,
        requested: run.requested.model,
        reported: selected?.model ?? "unreported",
        effort: reportedEffort ?? run.requested.effort + " (requested)",
        session:
          [...run.events].reverse().find((e) => e.sessionId)?.sessionId ?? "—",
      };
    })
    .sort((a, b) => a.started.localeCompare(b.started));
}
