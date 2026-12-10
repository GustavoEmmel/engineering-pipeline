import test from "node:test";
import assert from "node:assert/strict";
import { claudeUsage, codexUsage, prices } from "../dist/usage.js";
import { auditAttempt, writeModelAudit } from "../dist/audit.js";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const rate = prices()["gpt-6.2-astra"];
const stats = (input, read, write, output) => ({
  inputTokens: input,
  cachedInputTokens: read,
  cacheWriteInputTokens: write,
  outputTokens: output,
  totalTokens: input + output,
});
test("Codex pricing deduplicates cumulative notifications and applies context tiers per request", () => {
  const first = stats(12000, 5000, 2000, 600);
  const a = codexUsage(undefined, first, first, rate);
  assert.equal(a.usd, (5000 * 8 + 5000 * 0.4 + 2000 * 10 + 600 * 40) / 1e6);
  assert.equal(codexUsage(a, first, first, rate).usd, a.usd);
  const next = stats(300000, 100000, 20000, 2000);
  const total = stats(312000, 105000, 22000, 2600);
  const b = codexUsage(a, total, next, rate);
  assert.equal(
    b.usd,
    a.usd +
      ((180000 * 8 + 100000 * 0.4 + 20000 * 10) * 2 + 2000 * 40 * 1.5) / 1e6,
  );
  assert.equal(b.total, 314600);
  assert.equal(codexUsage(undefined, first, first).usd, null);
  assert.equal(codexUsage(undefined, total, next, rate).usd, null);
});
test("Claude counts cache use once and preserves missing pricing", () => {
  const usage = {
    model: {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadInputTokens: 3,
      cacheCreationInputTokens: 4,
      costUSD: 0.04,
    },
  };
  assert.equal(claudeUsage(usage).input, 8);
  assert.equal(claudeUsage(usage).total, 10);
  assert.equal(claudeUsage(usage).usd, 0.04);
  assert.equal(
    claudeUsage({ model: { inputTokens: 0, outputTokens: 0 } }).usd,
    null,
  );
  assert.equal(claudeUsage({}), undefined);
});
test("the audit averages only priced attempts and includes failed attempts with known usage", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "audit-mean-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pin = { model: "gpt-6.2-astra", effort: "xhigh" };
  for (const [status, usd] of [
    ["verified", 0.1],
    ["failed", 0.3],
    ["failed", null],
  ]) {
    const emit = auditAttempt(dir, "fix", pin);
    emit({
      status: "usage",
      metrics: {
        input: 5,
        output: 5,
        total: 10,
        cached: 0,
        written: 0,
        usd,
        basis: "test",
      },
    });
    emit({ status });
  }
  writeModelAudit(dir);
  const md = readFileSync(join(dir, "model-audit.md"), "utf8");
  assert.match(
    md,
    /\| fix \| 3 \| 30 \| [^|]+ \| \$0\.4000 \| \$0\.2000 \| 2\/3 \|/,
  );
});
