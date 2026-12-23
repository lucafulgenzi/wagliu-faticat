import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, endianness } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { desktopEnvironment, NativeWaylandIdle, waylandSocket } from "../src/collectors/wayland.js";
import { DesktopCollector } from "../src/collectors/desktop.js";
import { defaults } from "../src/core/config.js";
import type { ActivityEvent } from "../src/core/types.js";

function uint(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  if (endianness() === "LE") bytes.writeUInt32LE(value); else bytes.writeUInt32BE(value);
  return bytes;
}
function readUint(bytes: Buffer, offset = 0): number { return endianness() === "LE" ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset); }
function wireString(value: string) {
  const text = Buffer.from(value + "\0");
  return Buffer.concat([uint(text.length), text, Buffer.alloc((4 - text.length % 4) % 4)]);
}
function event(object: number, opcode: number, ...args: Buffer[]) {
  const body = Buffer.concat(args);
  return Buffer.concat([uint(object), uint((body.length + 8) * 65536 + opcode), body]);
}
async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for fixture compositor");
}

test("recover the graphical environment without importing unrelated systemd variables", () => {
  const environment = desktopEnvironment({ XDG_RUNTIME_DIR: "/run/user/1000", DISPLAY: ":1", PATH: "/bin" }, "XDG_SESSION_TYPE=wayland\nWAYLAND_DISPLAY=wayland-1\nDISPLAY=:0\nSECRET=do-not-import\nPATH=/untrusted");
  assert.equal(environment.XDG_SESSION_TYPE, "wayland");
  assert.equal(environment.DISPLAY, ":1");
  assert.equal(environment.PATH, "/bin");
  assert.equal(Object.hasOwn(environment, "SECRET"), false);
  assert.equal(waylandSocket(environment), "/run/user/1000/wayland-1");
  assert.equal(waylandSocket({ WAYLAND_DISPLAY: "/tmp/nested.sock" }), "/tmp/nested.sock");
  assert.equal(waylandSocket({ WAYLAND_DISPLAY: "../private", XDG_RUNTIME_DIR: "/run/user/1000" }), undefined);
  assert.equal(waylandSocket({}), undefined);
});

test("unavailable desktop observations are distinguishable from measured inactivity", async () => {
  let idleSeconds: number | undefined;
  const collector = new DesktopCollector(async () => ({ idleSeconds, provider: "fixture" }));
  const events: ActivityEvent[] = [];
  try {
    await collector.sample(defaults, (event) => events.push(event));
    idleSeconds = 600;
    await collector.sample(defaults, (event) => events.push(event));
    idleSeconds = 0;
    await collector.sample(defaults, (event) => events.push(event));
    assert.deepEqual(events.map((event) => event.type), ["human.unavailable", "human.idle", "human.active"]);
  } finally { collector.close(); }
});

test("native Wayland v2 waits for activity evidence, observes idle, resumes, and recovers after disconnect", async () => {
  const home = mkdtempSync(join(tmpdir(), "wayland-fixture-"));
  const path = join(home, "socket");
  let connection: Socket | undefined;
  let requests: { object: number; opcode: number; body: Buffer }[] = [];
  const server = createServer((socket) => {
    connection = socket;
    requests = [];
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const object = readUint(pending);
        const header = readUint(pending, 4);
        const length = header >>> 16;
        if (pending.length < length) return;
        const opcode = header & 0xffff;
        requests.push({ object, opcode, body: pending.subarray(8, length) });
        pending = pending.subarray(length);
        if (object === 1 && opcode === 0) {
          const advertised = Buffer.concat([event(2, 0, uint(10), wireString("wl_seat"), uint(7)), event(2, 0, uint(11), wireString("ext_idle_notifier_v1"), uint(2)), event(3, 0, uint(1))]);
          // Split the wire frames across packets to exercise incremental decode.
          socket.write(advertised.subarray(0, 7));
          socket.write(advertised.subarray(7));
        }
      }
    });
  });
  const idle = new NativeWaylandIdle();
  try {
    server.listen(path);
    await once(server, "listening");
    assert.equal(idle.read(path, 300), undefined);
    await until(() => requests.filter((request) => request.object === 5 && request.opcode === 2).length === 2);
    const main = requests.find((request) => request.object === 5 && readUint(request.body) === 6)!;
    assert.equal(readUint(main.body, 4), 300000);
    assert.equal(idle.read(path, 300), undefined);
    connection!.write(event(7, 0));
    connection!.write(event(7, 1));
    await until(() => idle.read(path, 300) === 0);
    await until(() => requests.some((request) => request.object === 7 && request.opcode === 0));
    connection!.write(event(6, 0));
    await until(() => idle.read(path, 300) === 300);
    connection!.write(event(6, 1));
    await until(() => idle.read(path, 300) === 0);
    connection!.destroy();
    await until(() => !idle.connected);
    assert.equal(idle.read(path, 300), undefined);
    assert.equal(idle.read(path, 60), undefined); // new threshold creates fresh notification
    await until(() => requests.some((request) => request.object === 5 && request.opcode === 2 && readUint(request.body, 4) === 60000));
  } finally {
    idle.close();
    connection?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});
