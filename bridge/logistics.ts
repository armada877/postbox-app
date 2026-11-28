import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

export type Hc = (args: string[]) => Promise<string>;
export type Grant = { terminal: string; command: string; cwd: string; pid: number; session: string; time: number; journal_id: number };
type Record = Command & { pid: number; time: number; session: string };
export interface PendingStore {
  read(address: string): Promise<string | null>;
  grant(address: string, grant: Grant): Promise<void>;
  drop(address: string): Promise<void>;
  prune(maxAgeMs: number): Promise<void>;
}

export const NO_PENDING: PendingStore = {
  read: async () => null,
  grant: async () => {
    throw new Error("no pending folder");
  },
  drop: async () => undefined,
  prune: async () => undefined,
};

export type Option = { number: number; label: string; description: string };
export type Dialog = {
  terminal: string;
  role: string;
  kind: "question" | "permission" | "message";
  ref: string;
  title: string;
  decision: string;
  summary: string;
  screen: string;
  options: Option[];
  manyQuestions: boolean;
  fullScreen: string;
  command: Command | null;
  startedBeforeHooks: boolean;
  address: string;
};
export type Agent = {
  terminal: string;
  role: string;
  parent: string;
  state: string;
  doing: string;
  title: string;
  since: number | null;
  waiting: boolean;
  goal: Goal | null;
};
export type Goal = { state: string; open: string[] };
export type GoalReader = (path: string) => Promise<string | null>;
export type Command = { text: string; cwd: string; description: string };
type Result = { code: number; error?: string };

const NAME = /^[\w.-]{1,64}$/;
const SCREEN_LINES = 200;
const DIALOG_LINES = 120;
const MAX_ANSWER = 2000;
const RULE = /^\s*─{8,}\s*$/;
const FOOTER = /^\s*(Enter to (select|confirm)|Esc to cancel)/;
const OPTION = /^\s*(?:❯\s*)?(\d{1,2})\.\s+(.+?)\s*$/;
const FREE_TEXT = /^Type something\.?$/;
const NOT_AN_ANSWER = /^(Type something\.?|Chat about this)$/;
const CHECKBOX = /^\[.\]\s/;
const CLOSE_CHECKS = 20;
const DASHES = /^\s*╌{8,}\s*$/;
const ADDRESS = /^[a-z0-9]{1,16}$/;
const SESSION = /^[\w-]{1,64}$/;
const RECORD_BEFORE_MS = 10_000;
const RECORD_AFTER_MS = 2_000;
const MAX_COMMAND = 20_000;
const GRANT_S = 120;
const PEEK_LINES = 40;
const MAX_STATE_FILE = 16 * 1024;
const MAX_OPEN_ITEMS = 8;
const SENT_FROM = "sent from the passkey page by the user, not by an agent";

export type Ledger = { claim(keys: string[]): boolean; has(key: string): boolean };
export type Pause = () => Promise<void>;

export class MemoryLedger implements Ledger {
  private used = new Set<string>();

  claim(keys: string[]) {
    if (keys.some((key) => this.used.has(key))) return false;
    keys.forEach((key) => this.used.add(key));
    return true;
  }

  has(key: string) {
    return this.used.has(key);
  }
}

export class SqliteLedger implements Ledger {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("create table if not exists answered (key text primary key, time integer not null)");
  }

  claim(keys: string[]) {
    const insert = this.db.prepare("insert into answered (key, time) values (?, ?)");
    this.db.exec("begin immediate");
    try {
      for (const key of keys) insert.run(key, Date.now());
      this.db.exec("commit");
      return true;
    } catch {
      this.db.exec("rollback");
      return false;
    }
  }

  has(key: string) {
    return this.db.prepare("select 1 from answered where key = ?").get(key) !== undefined;
  }
}

export function flatten(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
}

function cleanScreen(text: string) {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[^\P{Cc}\n]/gu, "")
    .split("\n")
    .filter((line) => !line.startsWith("[hc] "))
    .join("\n")
    .trimEnd();
}

export function withoutBlink(screen: string) {
  return screen.replace(/^● /gmu, "  ");
}

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function dialogPart(screen: string, kind: Dialog["kind"] = "question") {
  const lines = cleanScreen(screen).split("\n");
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  const rules = lines.slice(0, end).flatMap((line, index) => (RULE.test(line) ? [index] : []));
  const top = kind === "permission" ? rules.at(-1) : rules.at(-2);
  const start = top === undefined ? 0 : top + 1;
  const text = lines.slice(Math.max(start, end - DIALOG_LINES), end).filter((line) => !RULE.test(line)).join("\n").trim();
  return text;
}

function allOptionsIn(part: string): Option[] {
  const options: Option[] = [];
  for (const line of part.split("\n")) {
    if (FOOTER.test(line)) break;
    const match = OPTION.exec(line);
    if (match) {
      options.push({ number: Number(match[1]), label: match[2], description: "" });
      continue;
    }
    const last = options.at(-1);
    if (last && line.trim() && /^\s{3,}/.test(line)) last.description = flatten(`${last.description} ${line}`);
  }
  return options;
}

export function optionsIn(part: string): Option[] {
  return allOptionsIn(part).filter((option) => !NOT_AN_ANSWER.test(option.label));
}

function freeTextNumber(part: string) {
  return allOptionsIn(part).find((option) => FREE_TEXT.test(option.label))?.number;
}

function promptIdentity(part: string) {
  return hash(part.split("\n").filter((line) => !FOOTER.test(line)).map((line) => line.replace(/❯/g, " ").trim()).join("\n"));
}

function decisionKey(terminal: string, decision: string) {
  return `decision:${terminal}:${hash(decision)}`;
}

export function goalIn(text: string): Goal | null {
  const lines = text.split("\n");
  const stateLine = lines.find((line) => line.startsWith("State:"));
  const start = lines.findIndex((line) => /^Open items:\s*$/.test(line));
  const open: string[] = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (!line.startsWith("- ")) break;
    if (open.length < MAX_OPEN_ITEMS) open.push(flatten(line.slice(2)));
  }
  if (!stateLine && !open.length) return null;
  return { state: flatten((stateLine ?? "").slice("State:".length)), open };
}

export function stateFileReader(root = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "hc")): GoalReader {
  return async (path) => {
    if (!path.startsWith("/") || !path.endsWith(`${sep}state.md`)) return null;
    const [real, base] = await Promise.all([realpath(path), realpath(root)]).catch(() => [null, null]);
    if (!real || !base || !real.startsWith(base + sep) || !real.endsWith(`${sep}state.md`)) return null;
    return readSmallFile(real, MAX_STATE_FILE);
  };
}

async function readSmallFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => null);
  if (!file) return null;
  try {
    if (!(await file.stat()).isFile()) return null;
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, limit + 1, 0);
    return bytesRead > limit ? null : buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}

export const NO_GOALS: GoalReader = async () => null;

async function goalOf(record: any, readGoal: GoalReader) {
  const path = record?.labels?.state;
  if (typeof path !== "string" || !path) return null;
  const text = await readGoal(path).catch(() => null);
  return text === null ? null : goalIn(text);
}

function agentOf(record: any, nameOf: Map<string, string>, goal: Goal | null): Agent | null {
  const name = String(record.name ?? "");
  if (!NAME.test(name)) return null;
  const status = record.status ?? {};
  const labels = record.labels ?? {};
  const state = flatten(String(status.state ?? record.state ?? "unknown"));
  return {
    terminal: name,
    role: flatten(String(labels.role ?? "")),
    parent: nameOf.get(String(record.parent ?? "")) ?? "",
    state,
    doing: flatten(String(status.msg ?? "")),
    title: flatten(String(record.title ?? "")),
    since: Number.isFinite(record.status_ms) ? record.status_ms : null,
    waiting: state === "blocked" || typeof labels.decision === "string" && flatten(labels.decision) !== "",
    goal,
  };
}

export function commandOnScreen(part: string) {
  const lines = part.split("\n");
  const marks = lines.flatMap((line, index) => (DASHES.test(line) ? [index] : []));
  if (marks.length < 2) return null;
  return lines.slice(marks[0] + 1, marks[1]).map((line) => line.replace(/^\s*│ ?/, "")).join("\n");
}

function squeeze(text: string) {
  return text.replace(/\s+/gu, "");
}

export function sameCommand(record: string, screen: string) {
  const shown = squeeze(screen);
  const real = squeeze(record);
  if (!shown) return false;
  if (shown === real) return true;
  return shown.endsWith("…") && shown.length > 1 && real.startsWith(shown.slice(0, -1));
}

export function readRecord(raw: string | null, terminal: any): Record | null {
  if (!raw) return null;
  let entry: any;
  try {
    entry = JSON.parse(raw);
  } catch {
    return null;
  }
  if (entry?.terminal !== terminal.address) return null;
  if (!Number.isInteger(entry.pid) || entry.pid !== terminal.foreground?.pid) return null;
  const changed = Number(terminal.status_ms);
  if (!Number.isFinite(changed) || !Number.isFinite(entry.time) || entry.time < changed - RECORD_BEFORE_MS || entry.time > changed + RECORD_AFTER_MS) return null;
  const text = entry.command;
  if (typeof text !== "string" || !text || text.length > MAX_COMMAND) return null;
  if (typeof entry.session !== "string" || !SESSION.test(entry.session) || typeof entry.cwd !== "string" || !entry.cwd) return null;
  return { text, cwd: entry.cwd, description: flatten(String(entry.description ?? "")), pid: entry.pid, time: entry.time, session: entry.session };
}

export class Logistics {
  private hc: Hc;
  private queues = new Map<string, Promise<unknown>>();
  private ledger: Ledger;
  private pending: PendingStore;
  private records = new WeakMap<Dialog, Record>();
  private pause: Pause;
  private hooksSince: number;
  private readGoal: GoalReader;

  constructor(hc: Hc, ledger: Ledger = new MemoryLedger(), pending: PendingStore = NO_PENDING, pause: Pause = () => new Promise((done) => setTimeout(done, 250)), hooksSince = 0, readGoal: GoalReader = NO_GOALS) {
    this.hc = hc;
    this.readGoal = readGoal;
    this.hooksSince = hooksSince;
    this.ledger = ledger;
    this.pending = pending;
    this.pause = pause;
  }

  private async commandOf(terminal: any, screen: string) {
    const address = String(terminal.address ?? "");
    if (!ADDRESS.test(address)) return null;
    const record = readRecord(await this.pending.read(address).catch(() => null), terminal);
    if (!record) return null;
    const shown = commandOnScreen(screen);
    if (shown === null || !sameCommand(record.text, shown)) return null;
    if (!optionsIn(screen).some((option) => option.number === 1 && option.label === "Yes")) return null;
    return record;
  }

  private startedBeforeHooks(terminal: any) {
    const created = Number(terminal.created_ms);
    return this.hooksSince > 0 && Number.isFinite(created) && created < this.hooksSince;
  }

  private async terminals(): Promise<any[]> {
    const listing = JSON.parse(await this.hc(["ls", "--json"]));
    const names = (Array.isArray(listing?.terminals) ? listing.terminals : [])
      .map((item: any) => String(item.name ?? item.address ?? ""))
      .filter((name: string) => NAME.test(name));
    const records = await Promise.all(names.map((name: string) => this.hc(["get", name, "--json"]).then((text) => JSON.parse(text)).catch(() => null)));
    return records.filter(Boolean);
  }

  private async dialogOf(terminal: any): Promise<Dialog | null> {
    const name = String(terminal.name ?? "");
    if (!NAME.test(name)) return null;
    const status = terminal.status ?? {};
    const labels = terminal.labels ?? {};
    const decision = typeof labels.decision === "string" ? flatten(labels.decision) : "";
    const blocked = status.state === "blocked";
    if (!blocked && !decision) return null;
    const kind = !blocked ? "message" : status.kind === "permission" ? "permission" : status.kind === "question" ? "question" : null;
    if (!kind) return null;
    if (kind === "message" && this.ledger.has(decisionKey(name, decision))) return null;
    const raw = await this.hc(["read", name, "--lines", String(SCREEN_LINES)]);
    const screen = dialogPart(raw, kind);
    const record = kind === "permission" ? await this.commandOf(terminal, screen) : null;
    const command = record && { text: record.text, cwd: record.cwd, description: record.description };
    const dialog: Dialog = {
      terminal: name,
      role: flatten(String(labels.role ?? "")),
      kind,
      ref: hash(`${kind}\n${withoutBlink(cleanScreen(raw))}\n${JSON.stringify(record)}`),
      title: flatten(String(terminal.title ?? "")),
      decision,
      summary: flatten(String(status.msg ?? "")),
      screen,
      options: kind === "question" ? optionsIn(screen) : [],
      manyQuestions: kind === "question" && /Submit/.test(screen.split("\n")[0] ?? ""),
      fullScreen: cleanScreen(raw),
      command,
      startedBeforeHooks: kind === "permission" && !record && this.startedBeforeHooks(terminal),
      address: String(terminal.address ?? ""),
    };
    if (record) this.records.set(dialog, record);
    return dialog;
  }

  async agents(): Promise<Agent[]> {
    const records = await this.terminals();
    const nameOf = new Map(records.map((record) => [String(record.address ?? ""), String(record.name ?? "")]));
    const goals = await Promise.all(records.map((record) => goalOf(record, this.readGoal)));
    return records.map((record, index) => agentOf(record, nameOf, goals[index])).filter((agent): agent is Agent => agent !== null);
  }

  async peek(name: string): Promise<{ terminal: string; screen: string } | null> {
    if (!NAME.test(name)) return null;
    const known = (await this.terminals()).some((record) => record.name === name);
    if (!known) return null;
    const screen = cleanScreen(await this.hc(["read", name, "--lines", String(PEEK_LINES)])).split("\n").slice(-PEEK_LINES).join("\n");
    return { terminal: name, screen };
  }

  async list(): Promise<Dialog[]> {
    const dialogs = await Promise.all((await this.terminals()).map((terminal) => this.dialogOf(terminal).catch(() => null)));
    return dialogs.filter((dialog): dialog is Dialog => dialog !== null);
  }

  async message(body: any): Promise<Result> {
    const terminal = String(body?.terminal ?? "");
    const queued = (this.queues.get(terminal) ?? Promise.resolve()).then(() => this.messageOnce(body));
    this.queues.set(terminal, queued.catch(() => undefined));
    return queued;
  }

  private async messageOnce(body: any): Promise<Result> {
    if (!NAME.test(body?.terminal ?? "") || !Number.isInteger(body.journal_id)) return { code: 400, error: "bad message" };
    const text = typeof body.text === "string" ? flatten(body.text) : "";
    if (!text || body.text.length > MAX_ANSWER) return { code: 400, error: `a message needs 1 to ${MAX_ANSWER} characters` };
    const record = (await this.terminals()).find((item) => item.name === body.terminal);
    if (!record) return { code: 404, error: "no such agent" };
    if (record.status?.state === "blocked") return { code: 409, error: "this agent has an open prompt; answer it in its question card" };
    if (!this.ledger.claim([`journal:${body.journal_id}`])) return { code: 409, error: "this message was already sent" };
    await this.hc(["send", body.terminal, `Postbox message from the user (${SENT_FROM}): "${text}". Check it: GET /journal/${body.journal_id} on the Postbox journal socket must show source "app", type "message", and this text.`]);
    return { code: 200 };
  }

  async answer(body: any): Promise<Result> {
    const terminal = String(body?.terminal ?? "");
    const queued = (this.queues.get(terminal) ?? Promise.resolve()).then(() => this.answerOnce(body));
    this.queues.set(terminal, queued.catch(() => undefined));
    return queued;
  }

  private async answerOnce(body: any): Promise<Result> {
    if (!NAME.test(body?.terminal ?? "") || typeof body.ref !== "string" || !Number.isInteger(body.journal_id)) return { code: 400, error: "bad answer" };
    const dialog = (await this.list()).find((item) => item.terminal === body.terminal);
    if (!dialog || dialog.ref !== body.ref) return { code: 409, error: "this dialog changed or closed; look again" };
    const problem = this.problemWith(dialog, body);
    if (problem) return problem;
    if (!this.ledger.claim([`ref:${dialog.terminal}:${dialog.ref}`, `journal:${body.journal_id}`])) return { code: 409, error: "this dialog already has an answer" };
    const result = await this.act(dialog, body);
    if (result.code === 200 && dialog.decision) this.ledger.claim([decisionKey(dialog.terminal, dialog.decision)]);
    return result;
  }

  private problemWith(dialog: Dialog, body: any): Result | null {
    if (dialog.kind === "permission") {
      if (body.permission === "deny") return null;
      if (body.permission !== "allow") return { code: 400, error: "a permission answer is allow or deny" };
      if (!dialog.command || !this.records.has(dialog)) return { code: 409, error: "Postbox has no exact command for this prompt; allow it in its terminal" };
      return null;
    }
    const text = typeof body.text === "string" ? flatten(body.text) : "";
    if (!text || body.text.length > MAX_ANSWER) return { code: 400, error: `answer needs 1 to ${MAX_ANSWER} characters` };
    return null;
  }

  private async act(dialog: Dialog, body: any): Promise<Result> {
    const proof = `Check it: GET /journal/${body.journal_id} on the Postbox journal socket must show source "app", type "answer", and this answer.`;
    if (dialog.kind === "permission") return body.permission === "allow" ? this.allow(dialog, body.journal_id, proof) : this.deny(dialog, proof);
    const text = flatten(body.text);
    if (dialog.kind === "question") return this.answerDialog(dialog, text, body.journal_id, proof);
    await this.hc(["send", dialog.terminal, `Postbox answer to your open decision "${dialog.decision}" (${SENT_FROM}). The user's answer: "${text}". Record it as the user's answer. ${proof}`]);
    return { code: 200 };
  }

  private async answerDialog(dialog: Dialog, text: string, journalId: number, proof: string): Promise<Result> {
    const options = allOptionsIn(dialog.screen);
    const simple = !dialog.manyQuestions && options.length > 0 && !options.some((option) => CHECKBOX.test(option.label));
    const picked = optionsIn(dialog.screen).find((option) => option.label === text);
    const freeText = freeTextNumber(dialog.screen);
    if ((picked || freeText !== undefined) && simple && !(await this.unchanged(dialog))) return { code: 409, error: "this dialog changed or closed; look again" };
    if (simple && picked) {
      await this.hc(["keys", dialog.terminal, String(picked.number)]);
    } else if (simple && freeText !== undefined) {
      await this.hc(["keys", dialog.terminal, String(freeText)]);
      if (!(await this.freeTextOpen(dialog, freeText))) return { code: 502, error: "Postbox could not open the dialog's text box; answer it in its terminal" };
      await this.hc(["send", "--force", dialog.terminal, `${text} (the user's answer, ${SENT_FROM}; journal ${journalId})`]);
    } else {
      await this.hc(["keys", dialog.terminal, "esc"]);
      if (!(await this.waitForClose(dialog))) return { code: 502, error: "Postbox pressed Esc, but the dialog is still open; answer it in its terminal" };
      await this.hc(["send", dialog.terminal, `Postbox answer to your open dialog (Esc closed it; ${SENT_FROM}). The user's answer: "${text}". Record it as the user's answer. ${proof}`]);
      return { code: 200 };
    }
    return (await this.waitForClose(dialog)) ? { code: 200 } : { code: 502, error: "Postbox answered, but the dialog is still open; answer it in its terminal" };
  }

  private async freeTextOpen(dialog: Dialog, number: number) {
    const focused = new RegExp(`^\\s*❯\\s*${number}\\.\\s+Type something`, "m");
    for (let check = 0; check < CLOSE_CHECKS; check++) {
      await this.pause();
      if (focused.test(cleanScreen(await this.hc(["read", dialog.terminal, "--lines", "40"])))) return true;
    }
    return false;
  }

  private async unchanged(dialog: Dialog) {
    const now = await this.dialogOf(JSON.parse(await this.hc(["get", dialog.terminal, "--json"])));
    return now !== null && now.kind === dialog.kind && now.ref === dialog.ref;
  }

  private async stillOpen(dialog: Dialog) {
    const record = JSON.parse(await this.hc(["get", dialog.terminal, "--json"]));
    if (record?.status?.state !== "blocked" || record.status.kind !== dialog.kind) return false;
    const raw = await this.hc(["read", dialog.terminal, "--lines", String(SCREEN_LINES)]);
    return promptIdentity(dialogPart(raw, dialog.kind)) === promptIdentity(dialog.screen);
  }

  private async waitForClose(dialog: Dialog) {
    for (let check = 0; check < CLOSE_CHECKS; check++) {
      if (!(await this.stillOpen(dialog))) return true;
      await this.pause();
    }
    return false;
  }

  private async allow(dialog: Dialog, journalId: number, proof: string): Promise<Result> {
    const record = this.records.get(dialog)!;
    await this.pending.grant(dialog.address, { terminal: dialog.address, command: record.text, cwd: record.cwd, pid: record.pid, session: record.session, time: Date.now(), journal_id: journalId });
    await this.pending.drop(dialog.address);
    await this.hc(["keys", dialog.terminal, "esc"]);
    if (!(await this.waitForClose(dialog))) return { code: 502, error: "Postbox pressed Esc, but the prompt is still open; allow it in its terminal" };
    await this.hc(["send", dialog.terminal, `Postbox answer (${SENT_FROM}): the user allowed the Bash command in the permission prompt that you showed, once. Esc closed the prompt. Run the same command again now, character for character, with no change. The Postbox hook allows that exact command once in the next ${GRANT_S} seconds. Any other command gets the normal prompt. ${proof}`]);
    return { code: 200 };
  }

  private async deny(dialog: Dialog, proof: string): Promise<Result> {
    await this.pending.drop(dialog.address).catch(() => undefined);
    await this.hc(["keys", dialog.terminal, "esc"]);
    if (!(await this.waitForClose(dialog))) return { code: 502, error: "Postbox pressed Esc, but the prompt is still open; deny it in its terminal" };
    await this.hc(["send", dialog.terminal, `Postbox answer (${SENT_FROM}): the user denied the permission prompt that you showed. Esc closed it. Do not try the same action another way. Ask the user if you need it. ${proof}`]);
    return { code: 200 };
  }
}
