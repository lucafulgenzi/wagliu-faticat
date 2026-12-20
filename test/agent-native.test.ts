import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "../src/core/config.js";
import { installHooks } from "../src/collectors/hooks.js";
import type { AgentSource } from "../src/collectors/hooks.js";
import { Store } from "../src/storage/store.js";
import { drain } from "../src/daemon/queue.js";

const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const systemClaudeSettings = ["/etc/claude-code/managed-settings.json", "/Library/Application Support/ClaudeCode/managed-settings.json"];
const systemCodexSettings = ["/etc/codex/hooks.json", "/etc/codex/requirements.toml"];

function messages(model: string) {
  const message = { id: "msg_mock_local", type: "message", role: "assistant", model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
  return { body: message, events: [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ] };
}

function responses(model: string) {
  const content = { type: "output_text", text: "OK", annotations: [] };
  const item = { id: "msg_mock_local", type: "message", role: "assistant", status: "completed", content: [content] };
  const response = { id: "resp_mock_local", object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model, output: [item], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }, error: null, incomplete_details: null, parallel_tool_calls: false };
  return { body: response, events: [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { ...content, text: "" } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "OK" },
    { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: "OK" },
    { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: content },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map((event, sequence_number) => ({ ...event, sequence_number })) };
}

async function runNative(source: AgentSource): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `wagliu-native-${source}-`));
  const config = join(root, source);
  mkdirSync(config);
  const location = paths(join(root, "tracking"));
  const settings = join(config, source === "claude" ? "settings.json" : "hooks.json");
  installHooks(source, location, cli, false, settings);
  let requests = 0;
  // Only a loopback mock endpoint receives requests. It never uses provider credentials.
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body || "{}") as { model?: string; stream?: boolean };
      if (req.url?.includes("count_tokens")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ input_tokens: 100 })); return; }
      if (!req.url?.includes(source === "claude" ? "/messages" : "/responses")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [], has_more: false })); return; }
      requests++;
      const result = source === "claude" ? messages(input.model ?? "claude-sonnet-4-6") : responses(input.model ?? "gpt-5.3-codex");
      if (input.stream !== false) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        for (const event of result.events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
      } else { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(result.body)); }
    } catch { res.statusCode = 400; res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME, LANG: "C.UTF-8", NO_PROXY: "127.0.0.1" };
  let args: string[];
  let childEnv: NodeJS.ProcessEnv;
  if (source === "claude") {
    childEnv = { ...env, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "local-mock-only", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" };
    args = ["-p", "Reply OK. Issue APP-123.", "--settings", settings, "--setting-sources", "user", "--no-session-persistence", "--model", "claude-sonnet-4-6", "--permission-mode", "dontAsk", "--tools", "", "--output-format", "json"];
  } else {
    childEnv = { ...env, CODEX_HOME: config, LOCAL_TEST_KEY: "local-mock-only" };
    writeFileSync(join(config, "config.toml"), `model = "gpt-5.3-codex"\nmodel_provider = "local_test"\n[model_providers.local_test]\nname = "Local test"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nenv_key = "LOCAL_TEST_KEY"\n`);
    // The test vets the exact hooks it just generated in a new isolated CODEX_HOME.
    // Production installation never bypasses the agent's trust review.
    args = ["--dangerously-bypass-hook-trust", "exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "--json", "Reply OK. Issue APP-123."];
  }
  try {
    const child = spawn(source, args, { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    child.stdout.on("data", (value) => { output += value.toString(); });
    child.stderr.on("data", (value) => { errors += value.toString(); });
    const timer = setTimeout(() => child.kill("SIGTERM"), 20000);
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }).finally(() => clearTimeout(timer));
    assert.equal(code, 0, errors.slice(0, 1000));
    assert.ok(output.includes("OK"));
    assert.ok(requests > 0);
    const store = new Store(location.database);
    try {
      drain(location, store);
      const events = store.events();
      const types = events.map((event) => event.type);
      for (const type of ["session.started", "turn.started", "turn.completed", "session.ended"]) assert.ok(types.includes(type as typeof types[number]), `Missing ${type} from ${source}`);
      assert.equal(events.find((event) => event.type === "turn.started")?.candidates[0]?.key, "APP-123");
    } finally { store.close(); }
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
}

for (const source of ["claude", "codex"] as const) test(`native ${source} hooks against isolated mock provider`, { timeout: 30000 }, async (context) => {
  if (process.env.WAGLIU_NATIVE_TESTS !== "1") { context.skip("Enable native integration tests explicitly"); return; }
  const systemSettings = source === "claude" ? systemClaudeSettings : systemCodexSettings;
  if (systemSettings.some(existsSync)) { context.skip("System-managed agent configuration present; use an isolated test machine"); return; }
  if (spawnSync(source, ["--version"], { timeout: 2000, stdio: "ignore" }).status !== 0) { context.skip("Agent unavailable"); return; }
  await runNative(source);
});
