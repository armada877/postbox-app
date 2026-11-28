import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { startBridge, messageFor, Outbox } from "../bridge/bridge.ts";

async function bridge(fail = () => false) {
  const sent: string[] = [];
  const outbox = new Outbox(":memory:");
  const server = startBridge({ host: "127.0.0.1", port: 0 }, outbox, async (text) => {
    if (fail()) throw new Error("terminal busy");
    sent.push(text);
  }, 20);
  await new Promise((done) => server.once("listening", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => fetch(url + path, { method: "POST", body: JSON.stringify(body) });
  return { sent, server, post, outbox };
}

test("a chat request becomes one line for the assistant", async (t) => {
  const { sent, server, post } = await bridge();
  t.after(() => server.close());
  assert.equal((await post("/chat", { journal_id: 4, text: "What is\nurgent?\u202e" })).status, 202);
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^Postbox chat from the user \(journal 4\): What is urgent\? -- /);
  assert.doesNotMatch(sent[0], /[\n\u202e]/);
});

test("a repeated journal entry goes to the assistant once", async (t) => {
  const { sent, server, post } = await bridge();
  t.after(() => server.close());
  await post("/decision", { journal_id: 7, id: "a-1", version: 3, decision: "approve" });
  await post("/decision", { journal_id: 7, id: "a-1", version: 3, decision: "approve" });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /approve action a-1 as written in journal entry 3 /);
});

test("the bridge refuses a request it does not know", async (t) => {
  const { sent, server, post } = await bridge();
  t.after(() => server.close());
  assert.equal((await post("/decision", { journal_id: 1, id: "a-1", decision: "delete" })).status, 400);
  assert.equal((await post("/chat", { text: "no journal id" })).status, 400);
  assert.equal((await post("/run", { journal_id: 1, text: "x" })).status, 400);
  assert.equal(sent.length, 0);
});

test("an edit points to the journal entry with the exact text", () => {
  const { target, text: message } = messageFor("/decision", { journal_id: 12, id: "a-1", version: 5, decision: "edit", text: "New\nreply" })!;
  assert.equal(target, "assistant");
  assert.match(message, /journal entry 5 \(GET \/journal\/5\)/);
  assert.match(message, /new text is in journal entry 12 \(GET \/journal\/12\)/);
  assert.doesNotMatch(message, /reply/);
});

test("a message or a new goal for h goes to the hypervisor with its journal entry", () => {
  const chat = messageFor("/hypervisor", { journal_id: 30, kind: "chat", text: "How are\nthe owners?" })!;
  assert.equal(chat.target, "hypervisor");
  assert.match(chat.text, /journal 30\): How are the owners\?/);
  assert.match(chat.text, /type "hypervisor"/);
  const goal = messageFor("/hypervisor", { journal_id: 31, kind: "goal", text: "Add dark mode" })!;
  assert.match(goal.text, /new goal from the user \(journal 31\)\. The user's words: "Add dark mode"/);
  assert.equal(messageFor("/hypervisor", { journal_id: 32, kind: "kill", text: "x" }), null);
  assert.equal(messageFor("/hypervisor", { journal_id: 33, kind: "chat", text: " " }), null);
});

test("the outbox keeps the target of each message", () => {
  const outbox = new Outbox(":memory:");
  outbox.add(1, { target: "hypervisor", text: "to h" });
  outbox.add(2, { target: "assistant", text: "to the assistant" });
  assert.deepEqual(outbox.unsent().map((item) => item.target), ["hypervisor", "assistant"]);
});

test("a failed send to h does not hold back the assistant, and h keeps its order", async (t) => {
  const outbox = new Outbox(":memory:");
  const tries: string[] = [];
  let hDown = true;
  const server = startBridge({ host: "127.0.0.1", port: 0 }, outbox, async (text, target) => {
    tries.push(`${target}:${text}`);
    if (target === "hypervisor" && hDown) throw new Error("h is gone");
  }, 60_000);
  t.after(() => server.close());
  await new Promise((done) => server.once("listening", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => fetch(url + path, { method: "POST", body: JSON.stringify(body) });
  outbox.add(1, { target: "hypervisor", text: "h first" });
  outbox.add(2, { target: "hypervisor", text: "h second" });
  assert.equal((await post("/chat", { journal_id: 3, text: "to the assistant" })).status, 202);
  await new Promise((done) => setTimeout(done, 30));
  assert.deepEqual(outbox.unsent().map((item) => item.journal_id), [1, 2]);
  assert.ok(tries.some((item) => item.startsWith("assistant:")));
  assert.ok(!tries.includes("hypervisor:h second"));
  hDown = false;
  tries.length = 0;
  assert.equal((await post("/chat", { journal_id: 4, text: "again" })).status, 202);
  await new Promise((done) => setTimeout(done, 30));
  assert.deepEqual(tries.filter((item) => item.startsWith("hypervisor:")), ["hypervisor:h first", "hypervisor:h second"]);
  assert.deepEqual(outbox.unsent(), []);
});

test("a seen request names the item and asks for nothing else", () => {
  const message = messageFor("/seen", { journal_id: 9, id: "i-1" })!;
  assert.equal(message.target, "assistant");
  assert.match(message.text, /^Postbox seen request from the user \(journal 9\): mark the mail of item i-1 as seen in HEY\. Change nothing else\./);
  assert.equal(messageFor("/seen", { journal_id: 9, id: "i 1; rm" }), null);
  assert.equal(messageFor("/seen", { id: "i-1" }), null);
});

test("the bridge refuses a decision without a version and chat over the limit", () => {
  assert.equal(messageFor("/decision", { journal_id: 1, id: "a-1", decision: "approve" }), null);
  assert.equal(messageFor("/chat", { journal_id: 1, text: "x".repeat(4001) }), null);
});

test("a failed send stays in the outbox and goes out on a retry", async (t) => {
  let failing = true;
  const { sent, server, post, outbox } = await bridge(() => failing);
  t.after(() => server.close());
  assert.equal((await post("/chat", { journal_id: 9, text: "Hi" })).status, 202);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(sent.length, 0);
  assert.equal(outbox.unsent().length, 1);
  failing = false;
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(sent.length, 1);
  assert.equal(outbox.unsent().length, 0);
});

test("the bridge socket is only for its own user", async (t) => {
  const socket = join(mkdtempSync(join(tmpdir(), "bridge-")), "run", "bridge.sock");
  const sent: string[] = [];
  const server = startBridge({ socket }, new Outbox(":memory:"), async (text) => { sent.push(text); });
  t.after(() => server.close());
  await new Promise((done) => server.once("listening", done));
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  const status = await new Promise((done) => {
    const body = JSON.stringify({ journal_id: 1, text: "hi" });
    request({ socketPath: socket, path: "/chat", method: "POST" }, (res) => done(res.statusCode)).end(body);
  });
  assert.equal(status, 202);
});

test("a failed send logs no message text", async (t) => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => logged.push(line);
  t.after(() => { console.error = original; });
  const { server, post } = await bridge(() => true);
  t.after(() => server.close());
  await post("/chat", { journal_id: 3, text: "secret-marker" });
  await new Promise((done) => setTimeout(done, 40));
  assert.ok(logged.length > 0);
  assert.ok(logged.every((line) => !line.includes("secret-marker")));
});
