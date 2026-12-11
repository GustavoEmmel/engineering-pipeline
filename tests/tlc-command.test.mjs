import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

test("the direct TLC command shares development hooks, preserves standalone installs and follows skill updates", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tlc command "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = "tlc-spec-driven";
  const script = join(root, "scripts/tlc_command.py");
  const source = join(root, "skills/start-development/SKILL.md");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "skills/start-development"), { recursive: true });
  cpSync(new URL("../scripts/tlc_command.py", import.meta.url), script);
  cpSync(new URL("../skills/start-development/SKILL.md", import.meta.url), source);

  function pin(tree) {
    writeFileSync(join(root, "skills.lock.json"), JSON.stringify({ [name]: { tree } }));
    const bundle = join(root, ".pipeline/skills", name, tree);
    for (const dir of ["scripts", "references"]) mkdirSync(join(bundle, dir), { recursive: true });
    writeFileSync(join(bundle, "SKILL.md"), "Upstream instructions");
    return bundle;
  }

  const bundle = pin("first");
  const fresh = join(root, "fresh", "skills");
  const profile = join(root, "existing");
  const installed = join(profile, "skills", name);
  const install = (...args) => execFileSync("python3", [script, ...args]);
  install(fresh);
  assert.ok(existsSync(join(fresh, name, "SKILL.md")));
  assert.ok(!existsSync(join(root, "fresh", "engineering-pipeline-backups")));

  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "SKILL.md"), "Personal edits to previous copy");
  install(join(profile, "skills"));
  install(join(profile, "skills"));
  const backups = join(profile, "engineering-pipeline-backups");
  assert.equal(readdirSync(backups).length, 1);
  assert.equal(readFileSync(join(backups, readdirSync(backups)[0], name, "SKILL.md"), "utf8"), "Personal edits to previous copy");

  const [, originalHeader, originalBody] = readFileSync(source, "utf8").split(/^---$/m);
  const [, header, body] = readFileSync(join(installed, "SKILL.md"), "utf8").split(/^---$/m);
  assert.deepEqual(parse(header), { ...parse(originalHeader), name });
  assert.equal(body, originalBody);
  assert.match(body, /engineering-pipeline" start-development FEATURE/);
  assert.equal(realpathSync(join(installed, "scripts")), realpathSync(join(bundle, "scripts")));

  const next = pin("next");
  install(); // The skill updater refreshes shared resources without touching a Claude profile.
  assert.equal(realpathSync(join(installed, "references")), realpathSync(join(next, "references")));
  assert.equal(readFileSync(join(next, "SKILL.md"), "utf8"), "Upstream instructions");
});
