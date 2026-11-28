import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { lstat, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Server } from "node:http";
import { listenOn, parseTarget, type Target } from "../src/listen.ts";
import { Logistics, NO_PENDING, SqliteLedger, stateFileReader, type PendingStore } from "./logistics.ts";

const run = promisify(execFile);
const MAX_TEXT = 4000;
const ID = /^[\w-]{1,64}$/;
const DECISIONS = ["approve", "reject", "edit"];
const PENDING_MAX_AGE_MS = 15 * 60_000;
const PRUNE_EVERY_MS = 60_000;
const REPLY_HINT = "Answer with POST /journal on the Postbox journal socket. See the Journal API in the Postbox README.";
const H_REPLY_HINT = 'Answer the user with POST /journal on the Postbox journal socket, type "hypervisor", body {"text": "..."}. See the Journal API in the Postbox README.';

export type Message = { target: "assistant" | "hypervisor"; text: string };

export type Forward = (text: string, target: Message["target"]) => Promise<void>;

export function sendWithHelper(executable: string, terminal: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [terminal, text], { stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`send helper failed: ${signal ?? code}`));
    });
  });
}

export function flatten(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
}

function hasText(body: any) {
  return typeof body.text === "string" && flatten(body.text) !== "" && body.text.length <= MAX_TEXT;
}

function hypervisorText(body: any) {
  const words = flatten(body.text);
  if (body.kind === "goal") return `Postbox new goal from the user (journal ${body.journal_id}). The user's words: "${words}". Start an owner for this goal. Tell the user which owner has it. -- ${H_REPLY_HINT}`;
  return `Postbox message to h from the user (journal ${body.journal_id}): ${words} -- ${H_REPLY_HINT}`;
}

export function messageFor(path: string, body: any): Message | null {
  if (!Number.isInteger(body?.journal_id)) return null;
  if (path === "/hypervisor" && ["chat", "goal"].includes(body.kind) && hasText(body)) return { target: "hypervisor", text: hypervisorText(body) };
  const text = assistantText(path, body);
  return text ? { target: "assistant", text } : null;
}

function assistantText(path: string, body: any) {
  if (path === "/chat" && hasText(body)) {
    return `Postbox chat from the user (journal ${body.journal_id}): ${flatten(body.text)} -- ${REPLY_HINT}`;
  }
  if (path === "/decision" && ID.test(body.id) && DECISIONS.includes(body.decision) && Number.isInteger(body.version)) {
    const scope = `action ${body.id} as written in journal entry ${body.version} (GET /journal/${body.version})`;
    const edit = body.decision === "edit" ? ` The new text is in journal entry ${body.journal_id} (GET /journal/${body.journal_id}). Use that exact text.` : "";
    return `Postbox decision from the user (journal ${body.journal_id}): ${body.decision} ${scope}.${edit} -- ${REPLY_HINT}`;
  }
  if (path === "/seen" && ID.test(body.id)) {
    return `Postbox seen request from the user (journal ${body.journal_id}): mark the mail of item ${body.id} as seen in HEY. Change nothing else. -- ${REPLY_HINT}`;
  }
  return null;
}

export class Outbox {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("create table if not exists outbox (journal_id integer primary key, text text not null, sent integer not null default 0, sent_at integer)");
    const columns = this.db.prepare("pragma table_info(outbox)").all() as any[];
    if (!columns.some((column) => column.name === "target")) this.db.exec("alter table outbox add column target text not null default 'assistant'");
  }

  prune(maxAgeMs: number, now = Date.now()) {
    this.db.prepare("update outbox set text = '' where sent = 1 and sent_at < ?").run(now - maxAgeMs);
  }

  add(journalId: number, message: Message) {
    this.db.prepare("insert or ignore into outbox (journal_id, text, target) values (?, ?, ?)").run(journalId, message.text, message.target);
  }

  unsent(): { journal_id: number; text: string; target: Message["target"] }[] {
    return this.db.prepare("select journal_id, text, target from outbox where sent = 0 order by journal_id").all() as any;
  }

  markSent(journalId: number) {
    this.db.prepare("update outbox set sent = 1, sent_at = ? where journal_id = ?").run(Date.now(), journalId);
  }
}

export const OUTBOX_TEXT_MS = 7 * 24 * 60 * 60_000;

export function startBridge(target: Target, outbox: Outbox, forward: Forward, retryMs = 15_000, logistics?: Logistics): Server {
  let running = false;

  async function sendAll() {
    if (running) return;
    running = true;
    const stuck = new Set<string>();
    try {
      for (const item of outbox.unsent()) {
        if (stuck.has(item.target)) continue;
        try {
          await forward(item.text, item.target);
          outbox.markSent(item.journal_id);
        } catch {
          console.error(`forward failed for journal ${item.journal_id}`);
          stuck.add(item.target);
        }
      }
    } finally {
      running = false;
    }
  }

  const server = createServer(async (req, res) => {
    if (logistics && req.method === "GET" && req.url === "/logistics") {
      try {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(await logistics.list()));
      } catch {
        return res.writeHead(502).end();
      }
    }
    if (logistics && req.method === "GET" && req.url === "/logistics/agents") {
      try {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(await logistics.agents()));
      } catch {
        return res.writeHead(502).end();
      }
    }
    const peek = req.url?.match(/^\/logistics\/agents\/([\w.-]{1,64})\/screen$/);
    if (logistics && req.method === "GET" && peek) {
      try {
        const screen = await logistics.peek(peek[1]);
        return screen ? res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(screen)) : res.writeHead(404).end();
      } catch {
        return res.writeHead(502).end();
      }
    }
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64 * 1024) return res.writeHead(413).end();
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return res.writeHead(400).end();
    }
    if (logistics && req.method === "POST" && req.url === "/logistics/answer") {
      try {
        const result = await logistics.answer(body);
        return res.writeHead(result.code, { "Content-Type": "application/json" }).end(JSON.stringify(result.error ? { error: result.error } : { ok: true }));
      } catch {
        return res.writeHead(502, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "could not reach the terminal" }));
      }
    }
    if (logistics && req.method === "POST" && req.url === "/logistics/message") {
      try {
        const result = await logistics.message(body);
        return res.writeHead(result.code, { "Content-Type": "application/json" }).end(JSON.stringify(result.error ? { error: result.error } : { ok: true }));
      } catch {
        return res.writeHead(502, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "could not reach the terminal" }));
      }
    }
    const message = req.method === "POST" ? messageFor(req.url ?? "", body) : null;
    if (!message) return res.writeHead(400).end();
    outbox.add(body.journal_id, message);
    res.writeHead(202).end();
    sendAll();
  });
  const timer = setInterval(() => {
    outbox.prune(OUTBOX_TEXT_MS);
    sendAll();
  }, retryMs);
  server.on("close", () => clearInterval(timer));
  return listenOn(server, target, sendAll);
}

export function folderStore(folder: string): PendingStore {
  return {
    read: (address) => readFile(join(folder, `${address}.pending.json`), "utf8").catch(() => null),
    async grant(address, grant) {
      const id = randomBytes(16).toString("hex");
      const temp = join(folder, `.${address}.${id}.tmp`);
      await writeFile(temp, JSON.stringify(grant), { mode: 0o600, flag: "wx" });
      await rename(temp, join(folder, `${address}.grant.${id}.json`));
    },
    drop: (address) => rm(join(folder, `${address}.pending.json`), { force: true }),
    async prune(maxAgeMs) {
      const limit = Date.now() - maxAgeMs;
      for (const name of await readdir(folder).catch(() => [])) {
        const path = join(folder, name);
        const info = await lstat(path).catch(() => null);
        if (info && info.mtimeMs < limit) await rm(path, { force: true }).catch(() => undefined);
      }
    },
  };
}

if (import.meta.main) {
  const sendHelper = process.env.BRIDGE_SEND;
  if (!sendHelper) throw new Error("missing BRIDGE_SEND");
  const terminal = process.env.ASSISTANT_TERMINAL ?? "assistant";
  const hypervisor = process.env.HYPERVISOR_TERMINAL ?? "h";
  const outbox = new Outbox(process.env.BRIDGE_OUTBOX ?? "bridge-outbox.db");
  const listen = process.env.BRIDGE_LISTEN;
  if (!listen) throw new Error("missing BRIDGE_LISTEN");
  const hc = async (args: string[]) => (await run("hc", args, { maxBuffer: 8 * 1024 * 1024 })).stdout;
  const pendingDir = process.env.BRIDGE_PENDING_DIR;
  const pending = pendingDir ? folderStore(pendingDir) : NO_PENDING;
  setInterval(() => pending.prune(PENDING_MAX_AGE_MS), PRUNE_EVERY_MS);
  const hooksSince = Number(process.env.BRIDGE_HOOKS_SINCE_MS ?? 0) || 0;
  const logistics = new Logistics(hc, new SqliteLedger(process.env.BRIDGE_OUTBOX ?? "bridge-outbox.db"), pending, undefined, hooksSince, stateFileReader());
  startBridge(parseTarget(listen), outbox, async (text, target) => {
    await sendWithHelper(sendHelper, target === "hypervisor" ? hypervisor : terminal, text);
  }, 15_000, logistics);
  console.log(`bridge forwards to ${terminal} and ${hypervisor}`);
}
