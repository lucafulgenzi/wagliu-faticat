import { createConnection, createServer } from "node:net";
import type { Server } from "node:net";
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";

export const MAX_REQUEST = 1024 * 1024;
const MAX_RESPONSE = 64 * 1024 * 1024;
export type Request = { action: string; data?: unknown };
export type Response = { ok: true; data?: unknown } | { ok: false; error: string };

export async function request(socketPath: string, message: Request, timeout = 3000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => socket.destroy(new Error("Local daemon request timed out")), timeout);
    let body = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(JSON.stringify(message) + "\n"));
    socket.on("data", (chunk: string) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_RESPONSE) { socket.destroy(new Error("Daemon response exceeds limit")); return; }
      const end = body.indexOf("\n");
      if (end < 0) return;
      try {
        const response = JSON.parse(body.slice(0, end)) as Response;
        if (response.ok) resolve(response.data);
        else reject(new Error(response.error));
      } catch (error) { reject(error); }
      finally { clearTimeout(timer); socket.destroy(); }
    });
    socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("close", () => { clearTimeout(timer); reject(new Error("Daemon closed connection")); });
  });
}

export async function listen(socketPath: string, handler: (message: Request) => unknown | Promise<unknown>): Promise<Server> {
  if (existsSync(socketPath)) {
    if (!lstatSync(socketPath).isSocket()) throw new Error("Daemon socket path is not a socket");
    try { await request(socketPath, { action: "ping" }, 500); throw new Error("Daemon is already running"); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ECONNREFUSED" && code !== "ENOENT") throw error;
      if (existsSync(socketPath)) unlinkSync(socketPath);
    }
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let body = "";
    let handled = false;
    const send = (response: Response): void => { if (!socket.destroyed) socket.end(JSON.stringify(response) + "\n"); };
    socket.setEncoding("utf8");
    socket.setTimeout(15000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (handled) return;
      body += chunk;
      if (Buffer.byteLength(body) > MAX_REQUEST) { handled = true; send({ ok: false, error: "Request exceeds limit" }); return; }
      const end = body.indexOf("\n");
      if (end === -1) return;
      handled = true;
      void Promise.resolve().then(() => {
        const input = JSON.parse(body.slice(0, end)) as Request;
        if (!input || typeof input.action !== "string") throw new Error("Invalid request");
        return handler(input);
      }).then((data) => send({ ok: true, data }), (error: unknown) => send({ ok: false, error: error instanceof Error ? error.message : "Request failed" }));
    });
    socket.on("end", () => { if (!handled) socket.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  chmodSync(socketPath, 0o600);
  return server;
}
