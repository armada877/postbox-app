import { DatabaseSync } from "node:sqlite";

export type Entry = { id: number; time: string; source: "assistant" | "app"; type: string; body: Record<string, unknown>; delivered: boolean };

const ID = /^[\w-]{1,64}$/;
const GROUPS = ["needs_you", "waiting", "done", "ignored"];
const KINDS = ["reply", "archive", "unsubscribe", "calendar", "other"];
const ACTION_STATES = ["proposed", "approved", "rejected", "done", "failed"];

const isText = (value: unknown) => typeof value === "string" && value.length > 0;

const assistantTypes: Record<string, (body: any) => boolean> = {
  triage: (body) => ID.test(body.id) && GROUPS.includes(body.group) && isText(body.title),
  action: (body) => ID.test(body.id) && KINDS.includes(body.kind) && isText(body.summary) && ACTION_STATES.includes(body.state ?? "proposed"),
  chat: (body) => isText(body.text),
  hypervisor: (body) => isText(body.text),
  remove: (body) => ID.test(body.id),
};

export function isValidAssistantEntry(type: string, body: unknown) {
  return type in assistantTypes && typeof body === "object" && body !== null && assistantTypes[type](body);
}

export class Journal {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`create table if not exists entries (
      id integer primary key autoincrement,
      time text not null,
      source text not null,
      type text not null,
      body text not null,
      delivered integer not null default 0
    )`);
  }

  append(source: Entry["source"], type: string, body: object) {
    const time = new Date().toISOString();
    const result = this.db
      .prepare("insert into entries (time, source, type, body, delivered) values (?, ?, ?, ?, ?)")
      .run(time, source, type, JSON.stringify(body), source === "assistant" ? 1 : 0);
    return Number(result.lastInsertRowid);
  }

  get(id: number): Entry | undefined {
    return this.list(id - 1).find((entry) => entry.id === id);
  }

  list(after = 0): Entry[] {
    return this.db
      .prepare("select * from entries where id > ? order by id")
      .all(after)
      .map((row: any) => ({ ...row, body: JSON.parse(row.body), delivered: row.delivered === 1 }));
  }

  undelivered(): Entry[] {
    return this.list().filter((entry) => !entry.delivered);
  }

  markDelivered(id: number) {
    this.db.prepare("update entries set delivered = 1 where id = ?").run(id);
  }

  prune(maxAgeMs: number, now = Date.now()) {
    const cutoff = new Date(now - maxAgeMs).toISOString();
    const entries = this.list();
    const current = new Map<string, number>();
    for (const entry of entries) {
      const id = String(entry.body.id ?? "");
      if (entry.type === "triage" || entry.type === "action") current.set(`${entry.type}:${id}`, entry.id);
      if (entry.type === "remove") {
        current.delete(`triage:${id}`);
        current.delete(`action:${id}`);
      }
    }
    const currentIds = new Set(current.values());
    const id = (entry: Entry) => String(entry.body.id ?? "");
    const isOld = (entry: Entry) => entry.time < cutoff && entry.delivered;
    const isStaleDecision = (entry: Entry) => entry.type === "decision" && !currentIds.has(Number(entry.body.version));
    const keptDecisions = entries.filter((entry) => entry.type === "decision" && !(isOld(entry) && isStaleDecision(entry)));
    const referenced = new Set(keptDecisions.map((entry) => Number(entry.body.version)));
    const isStale = (entry: Entry) => {
      if (entry.type === "chat" || entry.type === "hypervisor" || entry.type === "remove" || entry.type === "answer" || entry.type === "message") return true;
      if (entry.type === "seen") return !current.has(`triage:${id(entry)}`);
      if (entry.type === "triage" || entry.type === "action") return !currentIds.has(entry.id) && !referenced.has(entry.id);
      return isStaleDecision(entry);
    };
    const candidates = new Set(entries.filter((entry) => isOld(entry) && isStale(entry)).map((entry) => entry.id));
    const keptBefore = (removal: Entry) =>
      entries.some((entry) => entry.id < removal.id && !candidates.has(entry.id) && entry.type !== "remove" && entry.body.id === removal.body.id);
    const old = entries.filter((entry) => candidates.has(entry.id) && !(entry.type === "remove" && keptBefore(entry)));
    const remove = this.db.prepare("delete from entries where id = ?");
    for (const entry of old) remove.run(entry.id);
    return old.length;
  }

  isEmpty() {
    return this.list().length === 0;
  }
}

export function currentState(entries: Entry[]) {
  const triage = new Map<string, any>();
  const actions = new Map<string, any>();
  const chat: any[] = [];
  const hypervisor: any[] = [];
  const seen = new Map<string, boolean>();
  let updated = null;
  for (const entry of entries) {
    const body: any = entry.body;
    if (entry.source === "assistant") updated = entry.time;
    if (entry.type === "triage") triage.set(body.id, { action_ids: [], ...body });
    if (entry.type === "action") actions.set(body.id, { state: "proposed", ...body, version: entry.id });
    if (entry.type === "chat") chat.push({ from: entry.source === "assistant" ? "assistant" : "you", time: entry.time, text: body.text, delivered: entry.delivered });
    if (entry.type === "hypervisor") hypervisor.push({ from: entry.source === "assistant" ? "h" : "you", kind: body.kind === "goal" ? "goal" : "chat", time: entry.time, text: body.text, delivered: entry.delivered });
    if (entry.type === "remove") {
      triage.delete(body.id);
      actions.delete(body.id);
      seen.delete(body.id);
    }
    if (entry.type === "seen") seen.set(body.id, entry.delivered);
    if (entry.type === "decision" && actions.has(body.id) && actions.get(body.id).version === body.version) {
      const action = actions.get(body.id);
      action.state = body.decision === "reject" ? "rejected" : "approved";
      if (body.text) action.text = body.text;
      action.delivered = entry.delivered;
    }
  }
  const withSeen = (item: any) => (seen.has(item.id) ? { ...item, seen: true, seen_delivered: seen.get(item.id) } : item);
  return { updated, triage: [...triage.values()].map(withSeen), actions: [...actions.values()], chat, hypervisor };
}
