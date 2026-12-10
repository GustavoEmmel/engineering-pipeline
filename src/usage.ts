import { readFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "./config.js";

export type Usage = {
  input: number;
  output: number;
  cached: number;
  written: number;
  total: number;
  usd: number | null;
  basis: string;
};
export interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
}
export function claudeUsage(
  models: Record<string, ClaudeUsage> | undefined,
): Usage | undefined {
  const rows = Object.values(models ?? {});
  if (
    !rows.length ||
    rows.some(
      (r) =>
        !Number.isFinite(r.inputTokens) || !Number.isFinite(r.outputTokens),
    )
  )
    return;
  const sum = (key: keyof ClaudeUsage) =>
    rows.reduce((n, r) => n + (r[key] ?? 0), 0);
  const cached = sum("cacheReadInputTokens"),
    written = sum("cacheCreationInputTokens");
  const input = sum("inputTokens") + cached + written,
    output = sum("outputTokens");
  return {
    input,
    output,
    cached,
    written,
    total: input + output,
    usd: rows.every((r) => Number.isFinite(r.costUSD)) ? sum("costUSD") : null,
    basis: "Claude CLI per-model list-price estimate",
  };
}
type Breakdown = {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  totalTokens: number;
};
type Rate = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  longContextAbove: number;
  longInputMultiplier: number;
  longOutputMultiplier: number;
  source: string;
  checked: string;
};
export function prices(): Record<string, Rate> {
  return JSON.parse(readFileSync(join(home, "pricing.json"), "utf8"));
}
export function codexUsage(
  previous: Usage | undefined,
  total: Breakdown,
  last: Breakdown,
  rate?: Rate,
): Usage {
  // Notifications are cumulative. Price only the newly reported request.
  const input = total.inputTokens,
    output = total.outputTokens,
    cached = total.cachedInputTokens,
    written = total.cacheWriteInputTokens ?? 0;
  const prior = previous ?? {
    input: 0,
    output: 0,
    cached: 0,
    written: 0,
    usd: 0,
  };
  const inDelta = input - prior.input,
    readDelta = cached - prior.cached,
    writeDelta = written - prior.written,
    outDelta = output - prior.output;
  const ordinary = inDelta - readDelta - writeDelta;
  let usd = prior.usd;
  if (
    !rate ||
    usd === null ||
    Math.min(ordinary, readDelta, writeDelta, outDelta) < 0
  )
    usd = null;
  else if (inDelta || outDelta) {
    // A missing intermediate notification leaves the long-context tier ambiguous.
    if (
      inDelta > rate.longContextAbove &&
      (inDelta !== last.inputTokens || outDelta !== last.outputTokens)
    )
      usd = null;
    else {
      const long = last.inputTokens > rate.longContextAbove;
      const inputs =
        (ordinary * rate.input +
          readDelta * rate.cacheRead +
          writeDelta * rate.cacheWrite) *
        (long ? rate.longInputMultiplier : 1);
      usd +=
        (inputs +
          outDelta * rate.output * (long ? rate.longOutputMultiplier : 1)) /
        1e6;
    }
  }
  return {
    input,
    output,
    cached,
    written,
    total: total.totalTokens,
    usd,
    basis: rate
      ? "Standard API equivalent, 30-minute cache writes. Rates checked " +
        rate.checked +
        " at " +
        rate.source
      : "Model price unavailable",
  };
}
