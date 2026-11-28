import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { startPostbox, canonicalAddress } from "../src/server.ts";
import { currentState } from "../src/journal.ts";
import { mkdtempSync, readFileSync, existsSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTarget } from "../src/listen.ts";

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

async function fakeAssistant() {
  const received: { path: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received.push({ path: req.url ?? "", body: raw ? JSON.parse(raw) : null });
    if (req.url === "/logistics") return res.writeHead(200).end(JSON.stringify([{ terminal: "o-a", kind: "question", ref: "r1" }]));
    if (req.url === "/logistics/message") return res.writeHead(raw.includes('"o-busy"') ? 409 : 200).end(JSON.stringify(raw.includes('"o-busy"') ? { error: "this agent has an open prompt; answer it in its question card" } : { ok: true }));
    if (req.url === "/logistics/agents/o-a/screen") return res.writeHead(200).end(JSON.stringify({ terminal: "o-a", screen: "busy" }));
    if (req.url === "/logistics/answer") return res.writeHead(raw.includes('"r1"') ? 200 : 409).end(JSON.stringify(raw.includes('"r1"') ? { ok: true } : { error: "this dialog changed or closed; look again" }));
    res.writeHead(200).end("{}");
  }).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  return { received, server, url: `127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function start(assistantUrl: string, journalPath = ":memory:") {
  const pagePort = await freePort();
  const journalPort = await freePort();
  const enrollFile = join(mkdtempSync(join(tmpdir(), "postbox-")), "enroll");
  const postbox = startPostbox({
    journalPath,
    assistant: parseTarget(assistantUrl),
    allowedLogin: "me@example.com",
    origin: ORIGIN,
    enrollFile,
    ownAddresses: ["100.64.0.1", "fd7a:115c:a1e0::1"],
    devNoAuth: false,
    page: { host: "127.0.0.1", port: pagePort },
    journalApi: { host: "127.0.0.1", port: journalPort },
  });
  await new Promise((done) => setTimeout(done, 50));
  let cookie = "";
  const page = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${pagePort}${path}`, { ...init, headers: { "Content-Type": "application/json", "Tailscale-User-Login": "me@example.com", "X-Forwarded-For": "100.64.0.9", Origin: ORIGIN, cookie, ...init.headers } });
  const journal = (body?: unknown) =>
    fetch(`http://127.0.0.1:${journalPort}/journal`, body ? { method: "POST", body: JSON.stringify(body) } : {});
  const keepCookie = (response: Response) => {
    cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
    return response;
  };
  const enrollCode = () => (existsSync(enrollFile) ? readFileSync(enrollFile, "utf8").trim() : "none");
  const register = async (device = passkeyDevice(), code = enrollCode()) => {
    const options = await page("/auth/register/options", { method: "POST", body: JSON.stringify({ code }) });
    if (options.status !== 200) return options;
    const { challenge } = await options.json();
    return keepCookie(await page("/auth/register", { method: "POST", body: JSON.stringify({ code, ...device.registration(challenge) }) }));
  };
  const login = async (device: ReturnType<typeof passkeyDevice>, change: (body: any) => any = (body) => body) => {
    const { challenge } = await (await page("/auth/login/options", { method: "POST" })).json();
    return keepCookie(await page("/auth/login", { method: "POST", body: JSON.stringify(change(device.assertion(challenge))) }));
  };
  const signOut = () => { cookie = ""; };
  return { postbox, page, journal, register, login, signOut, enrollFile };
}

const ORIGIN = "https://postbox.example";
const b64 = (data: Buffer) => data.toString("base64url");

function passkeyDevice() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = b64(Buffer.from("device-1"));
  let counter = 0;
  const authData = (flags = 0x05) => {
    const data = Buffer.alloc(37);
    createHash("sha256").update("postbox.example").digest().copy(data);
    data[32] = flags;
    data.writeUInt32BE(++counter, 33);
    return data;
  };
  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN }));
  return {
    registration: (challenge: string) => ({
      id,
      clientDataJSON: b64(clientData("webauthn.create", challenge)),
      authenticatorData: b64(authData()),
      publicKey: b64(publicKey.export({ format: "der", type: "spki" })),
      publicKeyAlgorithm: -7,
    }),
    assertion: (challenge: string, flags = 0x05) => {
      const client = clientData("webauthn.get", challenge);
      const auth = authData(flags);
      const signature = sign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), privateKey);
      return { id, clientDataJSON: b64(client), authenticatorData: b64(auth), signature: b64(signature) };
    },
  };
}

const action = { type: "action", body: { id: "a-1", kind: "archive", summary: "Archive it", text: "Archive 3 mails." } };
const triage = { type: "triage", body: { id: "i-1", group: "needs_you", title: "Example", summary: "S", reason: "R", action_ids: ["a-1"] } };

test("the page shows what the assistant writes to the journal", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, journal, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  assert.equal((await journal([triage, action, { type: "chat", body: { text: "Hello" } }])).status, 200);
  const state = await (await page("/api/state")).json();
  assert.equal(state.triage[0].title, "Example");
  assert.equal(state.actions[0].state, "proposed");
  assert.equal(state.chat[0].from, "assistant");
});

test("a decision reaches the assistant and changes the action", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, journal, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  await journal([triage, action]);
  const { version } = (await (await page("/api/state")).json()).actions[0];
  assert.equal((await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "approve", version }) })).status, 200);
  assert.deepEqual(assistant.received.map((r) => [r.path, r.body.id, r.body.decision, r.body.version]), [["/decision", "a-1", "approve", version]]);
  const state = await (await page("/api/state")).json();
  assert.equal(state.actions[0].state, "approved");
  assert.equal(state.actions[0].delivered, true);
  assert.equal((await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "reject", version }) })).status, 409);
});

test("mark as seen reaches the assistant once and shows on the item", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, journal, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  await journal([triage]);
  assert.equal((await page("/api/items/i-1/seen", { method: "POST" })).status, 200);
  assert.deepEqual(assistant.received.map((r) => [r.path, r.body.id]), [["/seen", "i-1"]]);
  const item = (await (await page("/api/state")).json()).triage[0];
  assert.equal(item.seen, true);
  assert.equal(item.seen_delivered, true);
  assert.equal((await page("/api/items/i-1/seen", { method: "POST" })).status, 409);
  assert.equal((await page("/api/items/i-9/seen", { method: "POST" })).status, 404);
  await journal({ type: "triage", body: { ...triage.body, summary: "Changed" } });
  assert.equal((await (await page("/api/state")).json()).triage[0].seen, true);
  assert.equal(assistant.received.length, 1);
});

test("a chat message reaches the assistant", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  await page("/api/chat", { method: "POST", body: JSON.stringify({ text: "What is urgent?" }) });
  assert.deepEqual(assistant.received.map((r) => [r.path, r.body.text]), [["/chat", "What is urgent?"]]);
});

test("a message stays in the journal as not delivered when the assistant is down", async (t) => {
  const { postbox, page, register } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await register();
  await page("/api/chat", { method: "POST", body: JSON.stringify({ text: "Hi" }) });
  const state = await (await page("/api/state")).json();
  assert.equal(state.chat[0].delivered, false);
  assert.equal(postbox.journal.undelivered().length, 1);
});

test("the page refuses a request without the allowed login", async (t) => {
  const { postbox, page } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  assert.equal((await page("/", { headers: { "Tailscale-User-Login": "other@example.com" } })).status, 403);
});

test("the journal refuses a bad entry", async (t) => {
  const { postbox, journal } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  assert.equal((await journal({ type: "action", body: { id: "a-1", kind: "launch", summary: "x" } })).status, 400);
  assert.equal((await journal({ type: "drop_table", body: {} })).status, 400);
});

test("the page needs a passkey session", async (t) => {
  const { postbox, page, register, login, signOut } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  assert.equal((await page("/api/state")).status, 401);
  assert.equal((await page("/")).status, 200);
  const device = passkeyDevice();
  assert.equal((await register(device)).status, 200);
  assert.equal((await page("/api/state")).status, 200);
  signOut();
  assert.equal((await page("/api/state")).status, 401);
  assert.equal((await register(passkeyDevice())).status, 401);
  assert.equal((await login(passkeyDevice())).status, 401);
  assert.equal((await login(device, (body) => ({ ...body, signature: body.signature.slice(0, -4) + "AAAA" }))).status, 401);
  assert.equal((await login(device)).status, 200);
  assert.equal((await page("/api/state")).status, 200);
});

test("a sign-in lasts 7 days and survives a restart", async (t) => {
  const journalPath = join(mkdtempSync(join(tmpdir(), "postbox-")), "journal.db");
  const first = await start("127.0.0.1:1", journalPath);
  const registered = await first.register();
  first.postbox.close();
  const setCookie = registered.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /Max-Age=604800/);
  const cookie = setCookie.split(";")[0];
  const second = await start("127.0.0.1:1", journalPath);
  t.after(() => second.postbox.close());
  assert.equal((await second.page("/api/state", { headers: { cookie } })).status, 200);
  assert.equal((await second.page("/api/state", { headers: { cookie: "postbox_session=wrong" } })).status, 401);
});

test("sign out everywhere ends each sign-in", async (t) => {
  const { postbox, page, register, login, signOut } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  const device = passkeyDevice();
  const phone = (await register(device)).headers.get("set-cookie")!.split(";")[0];
  signOut();
  assert.equal((await page("/auth/sign-out-everywhere", { method: "POST" })).status, 401);
  await login(device);
  const ended = await page("/auth/sign-out-everywhere", { method: "POST" });
  assert.equal(ended.status, 200);
  assert.match(ended.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.equal((await page("/api/state")).status, 401);
  assert.equal((await page("/api/state", { headers: { cookie: phone } })).status, 401);
});

test("a passkey sign-in needs user verification and a fresh challenge", async (t) => {
  const { postbox, page, register, login, signOut } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  const device = passkeyDevice();
  await register(device);
  signOut();
  const { challenge } = await (await page("/auth/login/options", { method: "POST" })).json();
  const noFace = device.assertion(challenge, 0x01);
  assert.equal((await page("/auth/login", { method: "POST", body: JSON.stringify(noFace) })).status, 401);
  const used = device.assertion(challenge);
  assert.equal((await page("/auth/login", { method: "POST", body: JSON.stringify(used) })).status, 401);
  assert.equal((await login(device)).status, 200);
});

test("a write needs a JSON content type", async (t) => {
  const { postbox, page, register } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await register();
  const form = await page("/api/chat", { method: "POST", body: "text=hi", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(form.status, 415);
});

test("a decision for an action version the user did not see is refused", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, journal, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  await journal([triage, action]);
  const seen = (await (await page("/api/state")).json()).actions[0].version;
  await journal({ type: "action", body: { ...action.body, text: "Archive 300 mails." } });
  const response = await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "approve", version: seen }) });
  assert.equal(response.status, 409);
  assert.equal(assistant.received.length, 0);
  assert.equal((await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status, 400);
});

test("text over the limit is refused before it reaches the journal", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, journal, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  await journal([triage, action]);
  const { version } = (await (await page("/api/state")).json()).actions[0];
  const longEdit = await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "edit", version, text: "x".repeat(8001) }) });
  assert.equal(longEdit.status, 400);
  assert.equal((await page("/api/chat", { method: "POST", body: JSON.stringify({ text: "x".repeat(4001) }) })).status, 400);
  assert.equal(postbox.journal.undelivered().length, 0);
});

test("the journal API gives one entry by its ID", async (t) => {
  const { postbox, journal } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  const { ids } = await (await journal([triage, action])).json();
  const port = (postbox.journalApi.address() as AddressInfo).port;
  const entry = await (await fetch(`http://127.0.0.1:${port}/journal/${ids[1]}`)).json();
  assert.equal(entry.body.id, "a-1");
  assert.equal((await fetch(`http://127.0.0.1:${port}/journal/999`)).status, 404);
});

test("the first passkey needs the enrollment code from the server file", async (t) => {
  const { postbox, register, enrollFile } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  assert.equal(statSync(enrollFile).mode & 0o777, 0o600);
  assert.equal((await register(passkeyDevice(), "wrong-code")).status, 401);
  assert.equal((await register()).status, 200);
  assert.equal(existsSync(enrollFile), false);
});

test("a write from another origin is refused", async (t) => {
  const { postbox, page, register } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await register();
  const response = await page("/api/chat", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { Origin: "https://evil.example" } });
  assert.equal(response.status, 403);
  assert.equal(postbox.journal.list().length, 0);
});

test("old records go after 30 days, current ones stay", async (t) => {
  const { postbox, journal } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await journal([triage, action, { type: "chat", body: { text: "old" } }]);
  await journal({ type: "action", body: { ...action.body, text: "newer" } });
  await journal([{ type: "triage", body: { ...triage.body, id: "i-2" } }, { type: "remove", body: { id: "i-2" } }]);
  const later = Date.now() + 31 * 24 * 60 * 60_000;
  assert.equal(postbox.journal.prune(30 * 24 * 60 * 60_000, later), 4);
  const left = postbox.journal.list().map((entry) => [entry.type, entry.body.text ?? entry.body.id]);
  assert.deepEqual(left, [["triage", "i-1"], ["action", "newer"]]);
});

const DAY = 24 * 60 * 60_000;

test("an item stays seen after the assistant updates it and a prune runs, until a remove", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, journal, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  await register();
  await journal([triage]);
  await page("/api/items/i-1/seen", { method: "POST" });
  await journal({ type: "triage", body: { ...triage.body, summary: "Changed" } });
  postbox.journal.prune(30 * DAY, Date.now() + 31 * DAY);
  assert.deepEqual(postbox.journal.list().map((entry) => entry.type), ["seen", "triage"]);
  assert.equal((await (await page("/api/state")).json()).triage[0].seen, true);
  assert.equal((await page("/api/items/i-1/seen", { method: "POST" })).status, 409);
  await journal([{ type: "remove", body: { id: "i-1" } }, triage]);
  assert.equal((await (await page("/api/state")).json()).triage[0].seen, undefined);
});

test("a journal ID is never used twice, also after a prune", async (t) => {
  const { postbox, journal } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  const first = (await (await journal({ type: "chat", body: { text: "one" } })).json()).ids[0];
  postbox.journal.prune(30 * DAY, Date.now() + 31 * DAY);
  const second = (await (await journal({ type: "chat", body: { text: "two" } })).json()).ids[0];
  assert.ok(second > first);
});

test("an item restored after a remove stays after a prune", async (t) => {
  const { postbox, journal, page, register } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await register();
  await journal([action, { type: "remove", body: { id: "a-1" } }, action]);
  postbox.journal.prune(30 * DAY, Date.now() + 31 * DAY);
  const state = await (await page("/api/state")).json();
  assert.equal(state.actions.length, 1);
});

test("a prune keeps the action version that a pending decision names", async (t) => {
  const { postbox, journal, page, register } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await register();
  await journal([triage, action]);
  const { version } = (await (await page("/api/state")).json()).actions[0];
  await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "approve", version }) });
  await journal({ type: "action", body: { ...action.body, text: "newer" } });
  postbox.journal.prune(30 * DAY, Date.now() + 31 * DAY);
  assert.equal(postbox.journal.get(version)?.body.text, "Archive 3 mails.");
});

test("before a passkey exists, the page refuses the host's own addresses and a missing client address", async (t) => {
  const { postbox, page } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  assert.equal((await page("/", { headers: { "X-Forwarded-For": "100.64.0.1" } })).status, 403);
  assert.equal((await page("/", { headers: { "X-Forwarded-For": "FD7A:115C:A1E0::1" } })).status, 403);
  assert.equal((await page("/", { headers: { "X-Forwarded-For": "not-an-address" } })).status, 403);
  assert.equal((await page("/")).status, 200);
});

test("the enrollment file gets mode 600 also when an open file was there", async () => {
  const folder = mkdtempSync(join(tmpdir(), "postbox-"));
  const enrollFile = join(folder, "enroll");
  writeFileSync(enrollFile, "old", { mode: 0o644 });
  const config = { journalPath: ":memory:", assistant: parseTarget("127.0.0.1:1"), allowedLogin: "x", origin: ORIGIN, ownAddresses: [], devNoAuth: false };
  const postbox = startPostbox({ ...config, enrollFile, page: { host: "127.0.0.1", port: await freePort() }, journalApi: { host: "127.0.0.1", port: await freePort() } });
  postbox.close();
  assert.equal(statSync(enrollFile).mode & 0o777, 0o600);
  const link = join(folder, "link");
  symlinkSync(join(folder, "target"), link);
  assert.throws(() => startPostbox({ ...config, enrollFile: link, page: { host: "127.0.0.1", port: 1 }, journalApi: { host: "127.0.0.1", port: 1 } }), /is a link/);
});

test("a prune never changes what the page shows", async (t) => {
  const { postbox, journal, page, register } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  await register();
  await journal([triage, action]);
  const { version } = (await (await page("/api/state")).json()).actions[0];
  await page("/api/actions/a-1", { method: "POST", body: JSON.stringify({ decision: "approve", version }) });
  await journal([{ type: "remove", body: { id: "a-1" } }, { type: "chat", body: { text: "old" } }]);
  await journal([{ ...triage, body: { ...triage.body, id: "i-2" } }, { type: "remove", body: { id: "i-2" } }, { ...triage, body: { ...triage.body, id: "i-2" } }]);
  const shown = (state: ReturnType<typeof currentState>) => JSON.stringify({ triage: state.triage, actions: state.actions });
  const before = shown(currentState(postbox.journal.list()));
  postbox.journal.prune(30 * DAY, Date.now() + 31 * DAY);
  assert.equal(shown(currentState(postbox.journal.list())), before);
  postbox.journal.prune(30 * DAY, Date.now() + 62 * DAY);
  assert.equal(shown(currentState(postbox.journal.list())), before);
});

test("the host's own addresses get through after a passkey exists, and still need the passkey", async (t) => {
  const { postbox, page, register, login, signOut } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  const device = passkeyDevice();
  assert.equal((await register(device)).status, 200);
  signOut();
  const fromHost = { "X-Forwarded-For": "100.64.0.1" };
  assert.equal((await page("/", { headers: fromHost })).status, 200);
  assert.equal((await page("/api/state", { headers: fromHost })).status, 401);
  assert.equal((await page("/", { headers: { ...fromHost, "Tailscale-User-Login": "other@example.com" } })).status, 403);
  assert.equal((await page("/auth/register/options", { method: "POST", headers: fromHost, body: JSON.stringify({ code: "x" }) })).status, 401);
  assert.equal((await login(device)).status, 200);
  assert.equal((await page("/api/state", { headers: { "X-Forwarded-For": "FD7A:115C:A1E0::1" } })).status, 200);
});

test("the self-address check compares addresses, not spellings", async (t) => {
  const { postbox, page } = await start("127.0.0.1:1");
  t.after(() => postbox.close());
  for (const spelling of ["fd7a:115c:a1e0:0:0:0:0:1", "FD7A:115C:A1E0:0000::0001", "::ffff:100.64.0.1", "::ffff:6440:1"]) {
    assert.equal((await page("/", { headers: { "X-Forwarded-For": spelling } })).status, 403, spelling);
  }
  assert.equal(canonicalAddress("::ffff:6440:1"), "100.64.0.1");
  assert.equal(canonicalAddress("nonsense"), null);
});

test("a server with an own address that is not valid does not start", () => {
  const config = { journalPath: ":memory:", assistant: parseTarget("127.0.0.1:1"), allowedLogin: "x", origin: ORIGIN, devNoAuth: false };
  const enrollFile = join(mkdtempSync(join(tmpdir(), "postbox-")), "enroll");
  assert.throws(() => startPostbox({ ...config, enrollFile, ownAddresses: ["100.64.0.300"], page: { host: "127.0.0.1", port: 1 }, journalApi: { host: "127.0.0.1", port: 1 } }), /not valid/);
});

test("the Logistics tab reads open dialogs and sends an answer once, with its journal entry", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  assert.equal((await page("/api/logistics")).status, 401);
  await register();
  assert.deepEqual(await (await page("/api/logistics")).json(), [{ terminal: "o-a", kind: "question", ref: "r1" }]);
  const answer = (ref: string) => page("/api/logistics/answer", { method: "POST", body: JSON.stringify({ terminal: "o-a", ref, text: "Blue" }) });
  assert.equal((await answer("r1")).status, 200);
  assert.equal((await answer("old")).status, 409);
  const sent = assistant.received.filter((r) => r.path === "/logistics/answer");
  const entry = postbox.journal.get(sent[0].body.journal_id)!;
  assert.deepEqual([entry.source, entry.type, entry.body.text, entry.delivered], ["app", "answer", "Blue", true]);
  assert.equal(postbox.journal.undelivered().length, 0);
  assert.equal((await page("/api/logistics/answer", { method: "POST", body: JSON.stringify({ terminal: "o-a", ref: "r1", text: "Blue" }), headers: { Origin: "https://evil.example" } })).status, 403);
});

test("an agent message goes to the bridge once, with its journal entry, and a peek needs a passkey", async (t) => {
  const assistant = await fakeAssistant();
  const { postbox, page, register } = await start(assistant.url);
  t.after(() => { postbox.close(); assistant.server.close(); });
  const send = (name: string, text: unknown, headers = {}) => page(`/api/agents/${name}/message`, { method: "POST", body: JSON.stringify({ text }), headers });
  assert.equal((await send("o-a", "hi")).status, 401);
  assert.equal((await page("/api/agents/o-a/screen")).status, 401);
  await register();
  assert.deepEqual(await (await page("/api/agents/o-a/screen")).json(), { terminal: "o-a", screen: "busy" });
  assert.equal((await send("o-a", "Use SQLite")).status, 200);
  assert.equal((await send("o-busy", "hi")).status, 409);
  assert.equal((await send("o-a", "")).status, 400);
  assert.equal((await send("o-a", "x".repeat(2001))).status, 400);
  assert.equal((await send("o-a", "hi", { Origin: "https://evil.example" })).status, 403);
  const sent = assistant.received.filter((r) => r.path === "/logistics/message");
  assert.equal(sent.length, 2);
  const entry = postbox.journal.get(sent[0].body.journal_id)!;
  assert.deepEqual([entry.source, entry.type, entry.body.terminal, entry.body.text, entry.delivered], ["app", "message", "o-a", "Use SQLite", true]);
});
