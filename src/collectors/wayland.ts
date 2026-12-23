import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { endianness } from "node:os";

// Wayland messages have native-endian uint32 object IDs and an opcode/size word.
// This client uses only wl_registry, wl_seat and ext_idle_notifier_v1 (v1/v2).
const littleEndian = endianness() === "LE";
function uint(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  if (littleEndian) bytes.writeUInt32LE(value); else bytes.writeUInt32BE(value);
  return bytes;
}
function readUint(bytes: Buffer, offset = 0): number { return littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset); }
function wireString(value: string): Buffer {
  const encoded = Buffer.from(value + "\0", "utf8");
  return Buffer.concat([uint(encoded.length), encoded, Buffer.alloc((4 - encoded.length % 4) % 4)]);
}
function message(object: number, opcode: number, ...args: Buffer[]): Buffer {
  const body = Buffer.concat(args);
  return Buffer.concat([uint(object), uint((body.length + 8) * 65536 + opcode), body]);
}
export function waylandSocket(environment: NodeJS.ProcessEnv): string | undefined {
  const display = environment.WAYLAND_DISPLAY;
  if (!display) return undefined;
  if (isAbsolute(display)) return display;
  return environment.XDG_RUNTIME_DIR && isAbsolute(environment.XDG_RUNTIME_DIR) && !display.includes("/") ? join(environment.XDG_RUNTIME_DIR, display) : undefined;
}

/** Recovers only graphical-session fields from the user manager, without altering the process environment. */
export function desktopEnvironment(inherited: NodeJS.ProcessEnv, managerOutput: string): NodeJS.ProcessEnv {
  const result = { ...inherited };
  const allowed = new Set(["DISPLAY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE", "XDG_RUNTIME_DIR", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"]);
  for (const line of managerOutput.split("\n")) {
    const separator = line.indexOf("=");
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (separator > 0 && allowed.has(key) && value && !value.includes("\0") && !result[key]) result[key] = value;
  }
  return result;
}

export class NativeWaylandIdle {
  private socket?: Socket;
  private path?: string;
  private threshold = 0;
  private retryAt = 0;
  private idle?: boolean;
  private activityObserved = false;
  private pending = Buffer.alloc(0);
  private seat?: number;
  private notifier?: { name: number; version: number };
  private configured = false;

  constructor(private readonly connect: (path: string) => Socket = createConnection) {}

  get connected(): boolean { return this.socket !== undefined; }

  read(path: string | undefined, threshold: number): number | undefined {
    if (path !== this.path || threshold !== this.threshold) {
      this.close();
      this.path = path;
      this.threshold = threshold;
    }
    if (!path) return undefined;
    if (!this.socket && Date.now() >= this.retryAt) this.open(path);
    // Initial protocol state is non-idle even if the user was already absent.
    // Wait for input evidence or an idle notification before sampling.
    return this.idle === true ? threshold : this.activityObserved && this.idle === false ? 0 : undefined;
  }

  private open(path: string): void {
    this.retryAt = Date.now() + 30000;
    this.pending = Buffer.alloc(0);
    this.idle = undefined;
    this.activityObserved = false;
    this.seat = undefined;
    this.notifier = undefined;
    this.configured = false;
    const socket = this.connect(path);
    this.socket = socket;
    socket.on("connect", () => {
      socket.write(message(1, 1, uint(2))); // get_registry
      socket.write(message(1, 0, uint(3))); // sync registry advertisement
    });
    socket.on("data", (chunk: Buffer) => {
      if (this.socket !== socket) return;
      try { this.consume(socket, chunk); } catch { socket.destroy(); }
    });
    const failed = (): void => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.idle = undefined;
      this.activityObserved = false;
    };
    socket.on("error", failed);
    socket.on("close", failed);
  }

  private consume(socket: Socket, chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= 8) {
      const object = readUint(this.pending);
      const header = readUint(this.pending, 4);
      const length = header >>> 16;
      const opcode = header & 0xffff;
      if (length < 8 || length % 4) throw new Error("Invalid Wayland message");
      if (this.pending.length < length) return;
      const body = this.pending.subarray(8, length);
      this.pending = this.pending.subarray(length);
      if (object === 1 && opcode === 0) throw new Error("Wayland protocol rejected request");
      if (object === 2 && opcode === 0) this.global(body);
      if (object === 2 && opcode === 1 && [this.seat, this.notifier?.name].includes(readUint(body))) socket.destroy();
      if (object === 3 && opcode === 0 && !this.configured) this.bind(socket);
      if (object === 6 && opcode === 0) this.idle = true;
      if (object === 6 && opcode === 1) { this.idle = false; this.activityObserved = true; }
      if (object === 7 && opcode === 1) {
        this.activityObserved = true;
        this.idle ??= false;
        socket.write(message(7, 0));
      }
    }
  }

  private global(body: Buffer): void {
    const name = readUint(body);
    const length = readUint(body, 4);
    const versionOffset = 8 + Math.ceil(length / 4) * 4;
    if (!length || versionOffset + 4 > body.length) throw new Error("Invalid Wayland global");
    const iface = body.toString("utf8", 8, 8 + length - 1);
    const version = readUint(body, versionOffset);
    if (iface === "wl_seat") this.seat ??= name;
    if (iface === "ext_idle_notifier_v1") this.notifier ??= { name, version: Math.min(version, 2) };
  }

  private bind(socket: Socket): void {
    if (this.seat === undefined || !this.notifier?.version) { socket.destroy(); return; }
    this.configured = true;
    socket.write(message(2, 0, uint(this.seat), wireString("wl_seat"), uint(1), uint(4)));
    socket.write(message(2, 0, uint(this.notifier.name), wireString("ext_idle_notifier_v1"), uint(this.notifier.version), uint(5)));
    const request = this.notifier.version >= 2 ? 2 : 1;
    socket.write(message(5, request, uint(6), uint(this.threshold * 1000), uint(4)));
    // A short observer establishes the first real activity after startup without
    // ever collecting keystrokes or pointer coordinates. Once resumed, remove it.
    socket.write(message(5, request, uint(7), uint(0), uint(4)));
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.idle = undefined;
    this.activityObserved = false;
    this.retryAt = 0;
    this.path = undefined;
    socket?.destroy();
  }
}
