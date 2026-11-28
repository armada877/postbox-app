import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { request, type Server } from "node:http";

export type Target = { socket: string } | { host: string; port: number };

export function parseTarget(text: string): Target {
  if (text.startsWith("/")) return { socket: text };
  const at = text.lastIndexOf(":");
  if (at < 1) throw new Error(`listen target must be an absolute socket path or host:port, not ${text}`);
  return { host: text.slice(0, at), port: Number(text.slice(at + 1)) };
}

export function listenOn(server: Server, target: Target, ready?: () => void) {
  if ("port" in target) return server.listen(target.port, target.host, ready);
  const folder = dirname(target.socket);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if ((statSync(folder).mode & 0o077) !== 0) throw new Error(`socket folder ${folder} must have mode 700`);
  rmSync(target.socket, { force: true });
  return server.listen(target.socket, () => {
    chmodSync(target.socket, 0o600);
    ready?.();
  });
}

export function postJson(target: Target, path: string, body: unknown, timeoutMs = 5000) {
  const data = JSON.stringify(body);
  const where = "socket" in target ? { socketPath: target.socket } : { host: target.host, port: target.port };
  return new Promise<number>((resolve, reject) => {
    const req = request({ ...where, path, method: "POST", timeout: timeoutMs, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

export function callJson(target: Target, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 15_000) {
  const data = body === undefined ? "" : JSON.stringify(body);
  const where = "socket" in target ? { socketPath: target.socket } : { host: target.host, port: target.port };
  return new Promise<{ code: number; body: any }>((resolve, reject) => {
    const req = request({ ...where, path, method, timeout: timeoutMs, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }, async (res) => {
      let raw = "";
      for await (const chunk of res) raw += chunk;
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      resolve({ code: res.statusCode ?? 0, body: parsed });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}
