import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";

export const home = fileURLToPath(new URL("../", import.meta.url));
export const tool = (name: string) => resolve(home, "node_modules/.bin", name);
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
const claude = z.strictObject({
  model: z
    .string()
    .regex(/^claude-[a-z]+-\d+(?:-\d+)*$/, "Use a versioned Claude model ID"),
  effort,
});
const codex = z.strictObject({
  model: z
    .string()
    .regex(
      /^gpt-\d+(?:\.\d+)*(?:-[a-z0-9]+)*$/,
      "Use a versioned Codex model ID",
    )
    .refine(
      (id) => !/(?:latest|preview|auto|default)$/.test(id),
      "Moving model aliases are unsupported",
    ),
  effort,
});
const schema = z.strictObject({
  models: z.strictObject({
    architect: claude,
    developer: claude,
    reviewer: codex,
  }),
  max_fix_iterations: z.number().int().nonnegative(),
});
export const config = () =>
  schema.parse(parse(readFileSync(resolve(home, "pipeline.yaml"), "utf8")));
export type Pin = z.infer<typeof claude>;
export type Role = keyof ReturnType<typeof config>["models"];
export const skillNames = [
  "tlc-spec-driven",
  "branch-breaker",
  "the-judge",
] as const;
export type Skill = (typeof skillNames)[number];
export const lockSchema = z.record(
  z.enum(skillNames),
  z.strictObject({
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    tree: z.string().regex(/^[a-f0-9]{40}$/),
  }),
);
export const skillLock = () =>
  lockSchema.parse(
    JSON.parse(readFileSync(resolve(home, "skills.lock.json"), "utf8")),
  );
export const skillDir = (name: Skill, lock: ReturnType<typeof skillLock>) =>
  resolve(home, ".pipeline/skills", name, lock[name].tree);
