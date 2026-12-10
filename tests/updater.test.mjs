import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  cpSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

test("skill checks, updates and locked reinstalls use the selected upstream tree", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pipeline-updater-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, "pipeline");
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  cpSync(
    fileURLToPath(new URL("../scripts/skills.py", import.meta.url)),
    join(checkout, "scripts/skills.py"),
  );
  const config = join(temp, "gitconfig");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
  };
  const repo = join(temp, "upstream"),
    skill = join(repo, "example");
  mkdirSync(skill, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git(
    "config",
    "--global",
    "url.file://" + repo + ".insteadOf",
    "https://github.com/example/fixture.git",
  );
  const sources = {
    example: { repo: "example/fixture", path: "example", branch: "main" },
  };
  const manifest = join(checkout, "skills.sources.json");
  writeFileSync(manifest, JSON.stringify(sources));
  const run = (mode) =>
    spawnSync("python3", ["scripts/skills.py", mode], {
      env,
      cwd: checkout,
      encoding: "utf8",
    });
  const lock = () =>
    JSON.parse(readFileSync(join(checkout, "skills.lock.json"), "utf8"));
  function revision(text) {
    writeFileSync(join(skill, "SKILL.md"), text);
    git("add", ".");
    git("commit", "-m", text);
  }
  revision("v1");
  assert.equal(run("check").status, 10);
  assert.equal(run("update").status, 0);
  const first = lock();
  assert.equal(run("check").status, 0);
  revision("v2");
  assert.equal(run("check").status, 10);
  assert.deepEqual(lock(), first);
  writeFileSync(
    manifest,
    JSON.stringify({
      ...sources,
      broken: { ...sources.example, path: "does-not-exist" },
    }),
  );
  assert.notEqual(run("update").status, 0);
  assert.deepEqual(lock(), first);
  writeFileSync(manifest, JSON.stringify(sources));
  assert.equal(run("update").status, 0);
  const latest = lock();
  assert.notEqual(first.example.tree, latest.example.tree);
  const path = (tree) => join(checkout, ".pipeline/skills/example", tree);
  assert.equal(
    readFileSync(join(path(first.example.tree), "SKILL.md"), "utf8"),
    "v1",
  );
  rmSync(path(latest.example.tree), { recursive: true });
  assert.equal(run("check").status, 10);
  revision("v3");
  assert.equal(run("install").status, 0);
  assert.ok(existsSync(path(latest.example.tree)));
  assert.equal(
    readFileSync(join(path(latest.example.tree), "SKILL.md"), "utf8"),
    "v2",
  );
});
