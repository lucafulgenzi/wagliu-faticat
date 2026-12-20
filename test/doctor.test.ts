import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { paths } from "../src/core/config.js";
import { Store } from "../src/storage/store.js";
import { executableAvailable } from "../src/diagnostics/doctor.js";

const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));

test("doctor diagnoses isolated configuration and database without starting monitoring", () => {
  const root = mkdtempSync(join(tmpdir(), "wagliu-doctor-"));
  try {
    const location = paths(join(root, "tracking"));
    const store = new Store(location.database);
    store.close();
    writeFileSync(location.config, JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
    const env = { ...process.env, WAGLIU_HOME: location.home, CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
    const result = JSON.parse(execFileSync(process.execPath, [cli, "doctor", "--json"], { env, encoding: "utf8" }));
    assert.equal(result.ok, true);
    assert.equal(result.checks.find((check: { id: string }) => check.id === "database").status, "ok");
    assert.equal(result.checks.find((check: { id: string }) => check.id === "hooks.claude").status, "warning");
    assert.equal(result.checks.find((check: { id: string }) => check.id === "daemon").status, "info");
    assert.ok(!existsSync(location.pid));
    assert.ok(!existsSync(location.socket));
    assert.equal(executableAvailable("a-command-that-does-not-exist"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("doctor reports malformed hook or user configuration with a failing exit code", () => {
  const root = mkdtempSync(join(tmpdir(), "wagliu-doctor-"));
  try {
    const location = paths(join(root, "tracking"));
    writeFileSync(location.config, "invalid JSON");
    const env = { ...process.env, WAGLIU_HOME: location.home, CLAUDE_CONFIG_DIR: location.home, CODEX_HOME: location.home };
    writeFileSync(join(location.home, "settings.json"), "{broken}");
    assert.throws(() => execFileSync(process.execPath, [cli, "doctor", "--json"], { env, encoding: "utf8" }), (error: unknown) => {
      const output = (error as { stdout?: string }).stdout;
      assert.ok(output);
      const result = JSON.parse(output!);
      assert.equal(result.ok, false);
      assert.equal(result.checks.find((check: { id: string }) => check.id === "config").status, "error");
      assert.equal(result.checks.find((check: { id: string }) => check.id === "hooks.claude").status, "error");
      return true;
    });
    assert.ok(!existsSync(location.pid));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
