import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { paths } from "../src/core/config.js";
import { request } from "../src/daemon/ipc.js";

const samples = Number(process.env.WAGLIU_BENCH_SAMPLES ?? 30);
if (!Number.isSafeInteger(samples) || samples < 2 || samples > 1000) throw new Error("WAGLIU_BENCH_SAMPLES must be between 2 and 1000");
const directory = mkdtempSync(join(tmpdir(), "wagliu-benchmark-"));
const home = join(directory, "tracking");
const repo = join(directory, "repo");
mkdirSync(repo);
execFileSync("git", ["-C", repo, "init", "-b", "feature/APP-123"], { stdio: "ignore" });
const location = paths(home);
writeFileSync(location.config, JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const env = { ...process.env, WAGLIU_HOME: home };
const run = (args: string[], input?: string) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", input, env, timeout: 15000 });
const metric = async () => await request(location.socket, { action: "metrics" }) as { at: number; cpu: { user: number; system: number }; memory: { rss: number } };
const size = (file: string): number => existsSync(file) ? statSync(file).size : 0;
try {
  run(["daemon", "start"]);
  const times: number[] = [];
  for (let index = 0; index < samples; index++) {
    const begin = performance.now();
    run(["hook", "codex"], JSON.stringify({ hook_event_name: index % 2 ? "Stop" : "UserPromptSubmit", session_id: `benchmark-${Math.floor(index / 2)}`, cwd: repo, prompt: "APP-123" }));
    times.push(performance.now() - begin);
  }
  times.sort((a, b) => a - b);
  const percentile = (q: number): number => Math.round(times[Math.max(0, Math.ceil(times.length * q) - 1)]! * 10) / 10;
  const status = await request(location.socket, { action: "status" }) as { recovery?: { supervisorPid?: number; workerPid?: number } };
  const supervisorPid = status.recovery?.supervisorPid;
  const before = await metric();
  await delay(3100);
  const after = await metric();
  const idleCpuPercent = ((after.cpu.user + after.cpu.system) - (before.cpu.user + before.cpu.system)) / ((after.at - before.at) * 10);
  const supervisorRss = supervisorPid ? Number(execFileSync("ps", ["-p", String(supervisorPid), "-o", "rss="], { encoding: "utf8" }).trim()) / 1024 : undefined;
  const workerPid = status.recovery?.workerPid;
  if (!workerPid) throw new Error("Supervisor did not register a worker for the benchmark");
  const recoveryStart = performance.now();
  process.kill(workerPid, "SIGKILL");
  let workerRecoveryMs: number | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    await delay(100);
    try {
      const recovered = await request(location.socket, { action: "ping" }, 250) as { pid?: number };
      if (recovered.pid && recovered.pid !== workerPid) { workerRecoveryMs = Math.round(performance.now() - recoveryStart); break; }
    } catch { /* wait for supervisor recovery */ }
  }
  if (workerRecoveryMs === undefined) throw new Error("Worker failed to recover during benchmark");
  console.log(JSON.stringify({ platform: process.platform, architecture: process.arch, node: process.version, samples, gitContext: true, desktopMonitoring: false, hookMedianMs: percentile(0.5), hookP95Ms: percentile(0.95), hookMaxMs: percentile(1), daemonRssMiB: Math.round(after.memory.rss / 1048576 * 10) / 10, supervisorRssMiB: supervisorRss === undefined ? undefined : Math.round(supervisorRss * 10) / 10, idleCpuPercent: Math.round(idleCpuPercent * 100) / 100, workerRecoveryMs, databaseBytes: size(location.database), walBytes: size(`${location.database}-wal`) }, null, 2));
} finally { try { run(["daemon", "stop"]); } finally { rmSync(directory, { recursive: true, force: true }); } }
