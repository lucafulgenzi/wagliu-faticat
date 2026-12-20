import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Paths } from "../core/config.js";
import { invocation } from "../core/runtime.js";

const marker = "wagliu-faticat managed startup";
const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function unit(value: string, command = true): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${command ? escaped.replace(/\$/g, () => "$$") : escaped}"`;
}

export function renderStartup(location: Paths, cli: string, platform: "darwin" | "linux"): string {
  if ([location.home, cli, process.execPath].some((value) => /[\r\n]/.test(value))) throw new Error("Startup paths cannot contain newlines");
  const command = invocation(cli, "daemon", "service");
  if (platform === "darwin") return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${marker} -->\n<plist version="1.0"><dict><key>Label</key><string>io.wagliu.faticat</string><key>ProgramArguments</key><array>${command.map((value) => `<string>${xml(value)}</string>`).join("")}</array><key>EnvironmentVariables</key><dict><key>WAGLIU_HOME</key><string>${xml(location.home)}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>5</integer><key>StandardErrorPath</key><string>${xml(location.log)}</string></dict></plist>\n`;
  return `# ${marker}\n[Unit]\nDescription=wagliu-faticat local daemon\nAfter=graphical-session.target\n[Service]\nType=simple\nEnvironment=${unit(`WAGLIU_HOME=${location.home}`, false)}\nExecStart=${command.map((value) => unit(value)).join(" ")}\nRestart=on-failure\nRestartSec=5\n[Install]\nWantedBy=default.target\n`;
}

export function startup(location: Paths, cli: string, remove: boolean): string {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") throw new Error("Startup integration is supported on Linux and macOS");
  const directory = mac ? join(homedir(), "Library", "LaunchAgents") : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user");
  const filename = mac ? "io.wagliu.faticat.plist" : "wagliu-faticat.service";
  const path = join(directory, filename);
  if (existsSync(path) && !readFileSync(path, "utf8").includes(marker)) throw new Error(`Existing startup configuration is not managed by wagliu-faticat: ${path}`);
  if (remove) {
    if (!existsSync(path)) return path;
    if (!mac) execFileSync("systemctl", ["--user", "disable", filename], { stdio: "ignore" });
    else try { execFileSync("launchctl", ["bootout", `gui/${process.getuid?.()}`, path], { stdio: "ignore" }); } catch { /* not loaded */ }
    unlinkSync(path);
    if (!mac) execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    return path;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path, renderStartup(location, cli, mac ? "darwin" : "linux"), { mode: 0o600 });
  if (!mac) {
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    execFileSync("systemctl", ["--user", "enable", filename], { stdio: "ignore" });
  }
  return path;
}
