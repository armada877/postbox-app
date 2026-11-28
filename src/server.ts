import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { closeSync, lstatSync, openSync, rmSync, writeSync, constants } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { Journal, currentState, isValidAssistantEntry } from "./journal.ts";
import { AssistantLink } from "./assistant.ts";
import { AuthError, Passkeys, SESSION_MS } from "./passkey.ts";
import { callJson, listenOn, type Target } from "./listen.ts";

export type Config = {
  journalPath: string;
  assistant: Target;
  allowedLogin: string;
  origin: string;
  enrollFile: string;
  ownAddresses: string[];
  devNoAuth: boolean;
  page: Target;
  journalApi: Target;
};

export const RETENTION_MS = 30 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
const RETRY_EVERY_MS = 15_000;

function writeSecret(path: string, text: string) {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`${path} is a link`);
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error;
  }
  rmSync(path, { force: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

const MAPPED_V4 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

export function canonicalAddress(text: string) {
  const address = text.trim();
  if (isIP(address) === 4) return new URL(`http://${address}/`).hostname;
  if (isIP(address) !== 6) return null;
  const v6 = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = MAPPED_V4.exec(v6);
  if (!mapped) return v6;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function clientAddress(req: IncomingMessage) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded !== "string") return null;
  return canonicalAddress(forwarded.split(",").at(-1)!);
}

const webDir = resolve(import.meta.dirname, "../web");
const staticFiles: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};
const DECISIONS = ["approve", "reject", "edit"];
const MAX_BODY = 64 * 1024;
export const MAX_CHAT_TEXT = 4000;
const MAX_ACTION_TEXT = 8000;
const MAX_AGENT_MESSAGE = 2000;

class HttpError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

async function readBody(req: IncomingMessage) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new HttpError(413, "body too large");
  }
  try {
    return JSON.parse(body || "{}");
  } catch {
    throw new HttpError(400, "body is not JSON");
  }
}

function send(res: ServerResponse, code: number, body: unknown, type = "application/json") {
  res.writeHead(code, { "Content-Type": type });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function serve(handler: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>) {
  return createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    handler(req, res, path).catch((error) => {
      if (error instanceof HttpError) send(res, error.code, { error: error.message });
      else if (error instanceof AuthError) send(res, 401, { error: error.message });
      else send(res, 500, { error: "server error" });
    });
  });
}

export function startPostbox(config: Config) {
  const journal = new Journal(config.journalPath);
  const assistant = new AssistantLink(journal, config.assistant);
  const passkeys = new Passkeys(journal.db, config.origin);
  const enrollCode = passkeys.newEnrollCode();
  if (enrollCode) writeSecret(config.enrollFile, enrollCode + "\n");
  const ownAddresses = new Set(
    config.ownAddresses.map((address) => {
      const canonical = canonicalAddress(address);
      if (!canonical) throw new Error(`POSTBOX_OWN_ADDRS has an address that is not valid: ${address}`);
      return canonical;
    }),
  );

  function startSession(res: ServerResponse, token: string) {
    res.setHeader("Set-Cookie", `postbox_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
    send(res, 200, { ok: true });
  }

  async function handleAuth(req: IncomingMessage, res: ServerResponse, path: string) {
    if (req.method === "GET" && path === "/auth/status") {
      return send(res, 200, { passkey: passkeys.hasPasskey(), signedIn: config.devNoAuth || passkeys.isSession(req.headers.cookie) });
    }
    if (req.method === "POST" && path === "/auth/register/options") return send(res, 200, passkeys.registerOptions(await readBody(req)));
    if (req.method === "POST" && path === "/auth/register") {
      const token = passkeys.register(await readBody(req));
      rmSync(config.enrollFile, { force: true });
      return startSession(res, token);
    }
    if (req.method === "POST" && path === "/auth/login/options") return send(res, 200, passkeys.loginOptions());
    if (req.method === "POST" && path === "/auth/login") return startSession(res, passkeys.login(await readBody(req)));
    if (req.method === "POST" && path === "/auth/sign-out-everywhere") {
      if (!config.devNoAuth && !passkeys.isSession(req.headers.cookie)) throw new HttpError(401, "sign in with your passkey");
      passkeys.endAllSessions();
      res.setHeader("Set-Cookie", "postbox_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
      return send(res, 200, { ok: true });
    }
    send(res, 404, "not found", "text/plain");
  }

  async function recordAndDeliver(type: string, body: object) {
    const id = journal.append("app", type, body);
    await assistant.deliver(journal.list(id - 1)[0]);
  }

  const page = serve(async (req, res, path) => {
    if (!config.devNoAuth) {
      const client = clientAddress(req);
      const enrollmentOpen = !passkeys.hasPasskey();
      if (!client || (enrollmentOpen && ownAddresses.has(client)) || req.headers["tailscale-user-login"] !== config.allowedLogin) {
        return send(res, 403, "forbidden", "text/plain");
      }
    }
    if (req.method === "POST" && !config.devNoAuth && req.headers.origin !== config.origin) {
      return send(res, 403, "forbidden", "text/plain");
    }
    if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      throw new HttpError(415, "send JSON");
    }
    if (req.method === "GET" && path in staticFiles) {
      const [file, type] = staticFiles[path];
      return send(res, 200, await readFile(join(webDir, file), "utf8"), type);
    }
    if (path.startsWith("/auth/")) return handleAuth(req, res, path);
    if (!config.devNoAuth && !passkeys.isSession(req.headers.cookie)) throw new HttpError(401, "sign in with your passkey");
    if (req.method === "GET" && path === "/api/state") return send(res, 200, currentState(journal.list()));
    const decision = path.match(/^\/api\/actions\/([\w-]{1,64})$/);
    if (req.method === "POST" && decision) {
      const body = await readBody(req);
      if (!DECISIONS.includes(body.decision)) throw new HttpError(400, "unknown decision");
      if (body.decision === "edit" && (typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_ACTION_TEXT)) {
        throw new HttpError(400, `edit needs text of 1 to ${MAX_ACTION_TEXT} characters`);
      }
      if (body.decision !== "edit" && body.text !== undefined) throw new HttpError(400, "only an edit has text");
      if (!Number.isInteger(body.version)) throw new HttpError(400, "decision needs the action version");
      const action = currentState(journal.list()).actions.find((item) => item.id === decision[1]);
      if (!action) throw new HttpError(404, "no such action");
      if (action.version !== body.version) throw new HttpError(409, "the assistant changed this action; look again");
      if (action.state !== "proposed") throw new HttpError(409, "action already decided");
      await recordAndDeliver("decision", { id: decision[1], version: body.version, decision: body.decision, ...(body.text ? { text: body.text } : {}) });
      return send(res, 200, { ok: true });
    }
    const seen = path.match(/^\/api\/items\/([\w-]{1,64})\/seen$/);
    if (req.method === "POST" && seen) {
      const item = currentState(journal.list()).triage.find((entry) => entry.id === seen[1]);
      if (!item) throw new HttpError(404, "no such item");
      if (item.seen) throw new HttpError(409, "already marked as seen");
      await recordAndDeliver("seen", { id: seen[1] });
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && path === "/api/logistics") {
      const reply = await callJson(config.assistant, "GET", "/logistics").catch(() => null);
      if (!reply || reply.code !== 200 || !Array.isArray(reply.body)) throw new HttpError(502, "could not read the open questions");
      return send(res, 200, reply.body);
    }
    if (req.method === "GET" && path === "/api/agents") {
      const reply = await callJson(config.assistant, "GET", "/logistics/agents").catch(() => null);
      if (!reply || reply.code !== 200 || !Array.isArray(reply.body)) throw new HttpError(502, "could not read the agents");
      return send(res, 200, reply.body);
    }
    const peek = path.match(/^\/api\/agents\/([\w.-]{1,64})\/screen$/);
    if (req.method === "GET" && peek) {
      const reply = await callJson(config.assistant, "GET", `/logistics/agents/${peek[1]}/screen`).catch(() => null);
      if (reply?.code === 404) throw new HttpError(404, "no such agent");
      if (!reply || reply.code !== 200 || typeof reply.body?.screen !== "string") throw new HttpError(502, "could not read the agent screen");
      return send(res, 200, { terminal: peek[1], screen: reply.body.screen });
    }
    const direct = path.match(/^\/api\/agents\/([\w.-]{1,64})\/message$/);
    if (req.method === "POST" && direct) {
      const body = await readBody(req);
      if (typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_AGENT_MESSAGE) throw new HttpError(400, `a message needs 1 to ${MAX_AGENT_MESSAGE} characters`);
      const message = { terminal: direct[1], text: body.text };
      const journalId = journal.append("app", "message", message);
      const reply = await callJson(config.assistant, "POST", "/logistics/message", { ...message, journal_id: journalId }).catch(() => null);
      journal.markDelivered(journalId);
      if (!reply) throw new HttpError(502, "could not reach the bridge");
      if (reply.code !== 200) throw new HttpError(reply.code, reply.body?.error ?? "message failed");
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/logistics/answer") {
      const body = await readBody(req);
      const answer = { terminal: body.terminal, ref: body.ref, text: body.text, permission: body.permission };
      const journalId = journal.append("app", "answer", answer);
      const reply = await callJson(config.assistant, "POST", "/logistics/answer", { ...answer, journal_id: journalId }).catch(() => null);
      journal.markDelivered(journalId);
      if (!reply) throw new HttpError(502, "could not reach the bridge");
      if (reply.code !== 200) throw new HttpError(reply.code, reply.body?.error ?? "answer failed");
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/chat") {
      const body = await readBody(req);
      if (typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_CHAT_TEXT) {
        throw new HttpError(400, `chat needs text of 1 to ${MAX_CHAT_TEXT} characters`);
      }
      await recordAndDeliver("chat", { text: body.text });
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/hypervisor") {
      const body = await readBody(req);
      if (typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_CHAT_TEXT) {
        throw new HttpError(400, `a message to the coordinator needs text of 1 to ${MAX_CHAT_TEXT} characters`);
      }
      if (body.kind !== "chat" && body.kind !== "goal") throw new HttpError(400, "kind must be chat or goal");
      await recordAndDeliver("hypervisor", { kind: body.kind, text: body.text });
      return send(res, 200, { ok: true });
    }
    send(res, 404, "not found", "text/plain");
  });

  const journalApi = serve(async (req, res, path) => {
    const one = path.match(/^\/journal\/(\d+)$/);
    if (req.method === "GET" && one) {
      const entry = journal.get(Number(one[1]));
      return entry ? send(res, 200, entry) : send(res, 404, "not found", "text/plain");
    }
    if (req.method === "GET" && path === "/journal") {
      const after = Number(new URL(req.url ?? "", "http://local").searchParams.get("after") ?? 0);
      return send(res, 200, journal.list(after));
    }
    if (req.method === "POST" && path === "/journal") {
      const body = await readBody(req);
      const entries = Array.isArray(body) ? body : [body];
      if (!entries.every((entry) => isValidAssistantEntry(entry.type, entry.body))) throw new HttpError(400, "bad entry");
      const ids = entries.map((entry) => journal.append("assistant", entry.type, entry.body));
      return send(res, 200, { ids });
    }
    send(res, 404, "not found", "text/plain");
  });

  listenOn(page, config.page);
  listenOn(journalApi, config.journalApi);
  const retryTimer = setInterval(() => assistant.retry(), RETRY_EVERY_MS);
  const pruneTimer = setInterval(() => journal.prune(RETENTION_MS), PRUNE_EVERY_MS);
  journal.prune(RETENTION_MS);

  return {
    journal,
    page,
    journalApi,
    close() {
      clearInterval(retryTimer);
      clearInterval(pruneTimer);
      page.close();
      journalApi.close();
    },
  };
}
