import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

export type BootInfo = { id: string; at: number };
export type ProcessState = { alive: boolean; identity?: string };

export function bootInfo(): BootInfo | undefined {
  try {
    if (process.platform === "linux") {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const seconds = Number(readFileSync("/proc/stat", "utf8").match(/^btime (\d+)$/m)?.[1]);
      if (id && Number.isSafeInteger(seconds) && seconds > 0) return { id: `linux:${id}`, at: seconds * 1000 };
    } else if (process.platform === "darwin") {
      const value = execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] });
      const match = value.match(/sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/);
      if (match) return { id: `darwin:${match[1]}:${match[2]}`, at: Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000) };
    }
  } catch { /* an unavailable boot identifier must not prevent tracking */ }
  return undefined;
}

export function processState(pid: number): ProcessState {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { alive: false };
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return { alive: false };
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      if (fields[0] === "Z" || fields[0] === "X") return { alive: false };
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (fields[19] && boot) return { alive: true, identity: `${boot}:${fields[19]}` };
    } else if (process.platform === "darwin") {
      const value = execFileSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "stat="], { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (/\sZ\S*$/.test(value)) return { alive: false };
      const started = value.replace(/\s+\S+$/, "").trim();
      if (started) return { alive: true, identity: started };
    }
  } catch {
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return { alive: false }; }
  }
  return { alive: true };
}

export function sameProcess(pid: number, identity: string | null): boolean {
  const state = processState(pid);
  return state.alive && (!identity || !state.identity || identity === state.identity);
}

/** Old releases persisted only a PID. Check its executable/arguments before treating it as their writer. */
export function legacyWriterAlive(pid: number): boolean {
  if (!processState(pid).alive) return false;
  try {
    const command = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] });
    return /wagliu-faticat|dist\/src\/cli\/main\.js/.test(command);
  } catch { return processState(pid).alive; }
}
