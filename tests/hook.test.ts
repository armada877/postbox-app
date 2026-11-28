import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderStore } from "../bridge/bridge.ts";

const HOOK = join(import.meta.dirname, "../hook/permission-hook.sh");

function folder() {
  return mkdtempSync(join(tmpdir(), "postbox-hook-"));
}

function runHook(dir: string, mode: string, event: any, terminal = "t42") {
  return execFileSync("sh", [HOOK, mode], {
    input: JSON.stringify(event),
    env: { PATH: "/usr/bin:/bin", HC_TERMINAL_ID: terminal, POSTBOX_PENDING_DIR: dir },
  }).toString();
}

const ask = (command: string, extra: any = {}, tool = "Bash") => ({
  hook_event_name: "PermissionRequest",
  tool_name: tool,
  session_id: SESSION,
  cwd: "/made-up",
  tool_input: { command, description: "Made-up step", content: "made-up private text" },
  ...extra,
});

const SESSION = "made-up-session";
const grants = (dir: string) => readdirSync(dir).filter((name) => name.includes(".grant."));
const grantFor = (command: string, extra: any = {}) => ({ terminal: "t42", command, cwd: "/made-up", pid: process.pid, session: SESSION, time: Date.now(), journal_id: 7, ...extra });

test("the record hook keeps only the Bash command fields, in a private file, and prints nothing", () => {
  const dir = folder();
  assert.equal(runHook(dir, "record", ask("ls -la")), "");
  const path = join(dir, "t42.pending.json");
  const entry = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(entry).sort(), ["command", "cwd", "description", "pid", "session", "terminal", "time"]);
  assert.equal(entry.command, "ls -la");
  assert.equal(entry.pid, process.pid);
  assert.equal(entry.session, SESSION);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(path, "utf8").includes("made-up private text"));
});

test("a prompt for another tool removes the record and keeps nothing", () => {
  const dir = folder();
  runHook(dir, "record", ask("ls"));
  runHook(dir, "record", ask("ignored", {}, "Write"));
  assert.deepEqual(readdirSync(dir), []);
});

test("the record hook removes files older than 15 minutes", () => {
  const dir = folder();
  const old = join(dir, "t7.pending.json");
  writeFileSync(old, "{}");
  utimesSync(old, new Date(Date.now() - 16 * 60_000), new Date(Date.now() - 16 * 60_000));
  runHook(dir, "record", ask("ls"));
  assert.ok(!existsSync(old));
});

test("a grant from the bridge allows that exact command once, for that terminal only", async () => {
  const dir = folder();
  await folderStore(dir).grant("t42", grantFor("npm install left-pad"));
  assert.equal(runHook(dir, "record", ask("npm install left-pad ")), "");
  assert.equal(runHook(dir, "record", ask("npm install left-pad"), "t43"), "");
  const out = JSON.parse(runHook(dir, "record", ask("npm install left-pad")));
  assert.equal(out.hookSpecificOutput.decision.behavior, "allow");
  assert.equal(runHook(dir, "record", ask("npm install left-pad")), "");
  assert.deepEqual(grants(dir), []);
});

test("a grant allows nothing in another folder, another session, or another agent process, and stays for the right call", async () => {
  const dir = folder();
  await folderStore(dir).grant("t42", grantFor("rm -rf ./build"));
  assert.equal(runHook(dir, "record", ask("rm -rf ./build", { cwd: "/elsewhere" })), "");
  assert.equal(runHook(dir, "record", ask("rm -rf ./build", { session_id: "other-session" })), "");
  assert.equal(grants(dir).length, 1);
  await folderStore(dir).grant("t42", grantFor("ls", { pid: 1 }));
  assert.equal(runHook(dir, "record", ask("ls")), "");
  assert.equal(JSON.parse(runHook(dir, "record", ask("rm -rf ./build"))).hookSpecificOutput.decision.behavior, "allow");
});

test("each grant is its own file, so a later grant does not replace or lose an earlier one", async () => {
  const dir = folder();
  await folderStore(dir).grant("t42", grantFor("echo a"));
  await folderStore(dir).grant("t42", grantFor("echo b"));
  assert.equal(grants(dir).length, 2);
  assert.ok(runHook(dir, "record", ask("echo a")).includes("allow"));
  assert.equal(runHook(dir, "record", ask("echo a")), "");
  assert.ok(runHook(dir, "record", ask("echo b")).includes("allow"));
  assert.deepEqual(grants(dir), []);
});

test("a grant older than 2 minutes allows nothing and is removed when the hook reads it", async () => {
  const dir = folder();
  await folderStore(dir).grant("t42", grantFor("ls", { time: Date.now() - 121_000 }));
  assert.equal(runHook(dir, "record", ask("ls")), "");
  assert.deepEqual(grants(dir), []);
});

test("a prompt that a grant answers leaves no pending record, so Postbox shows no card for it", async () => {
  const dir = folder();
  runHook(dir, "record", ask("hey compose --help"));
  await folderStore(dir).grant("t42", grantFor("hey compose --help"));
  assert.ok(runHook(dir, "record", ask("hey compose --help")).includes("allow"));
  assert.deepEqual(readdirSync(dir), []);
});

test("the PreToolUse hook does nothing and keeps the grant for the prompt", async () => {
  const dir = folder();
  await folderStore(dir).grant("t42", grantFor("ls"));
  assert.equal(runHook(dir, "grant", { ...ask("ls"), hook_event_name: "PreToolUse" }), "");
  assert.equal(grants(dir).length, 1);
});

test("the bridge removes files older than the limit, on its own timer", async () => {
  const dir = folder();
  const old = join(dir, "t7.pending.json");
  writeFileSync(old, "{}");
  writeFileSync(join(dir, "t8.pending.json"), "{}");
  utimesSync(old, new Date(Date.now() - 16 * 60_000), new Date(Date.now() - 16 * 60_000));
  await folderStore(dir).prune(15 * 60_000);
  assert.deepEqual(readdirSync(dir), ["t8.pending.json"]);
});

function runHookLater(dir: string, event: any) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile("sh", [HOOK, "record"], { env: { PATH: "/usr/bin:/bin", HC_TERMINAL_ID: "t42", POSTBOX_PENDING_DIR: dir } }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin!.end(JSON.stringify(event));
  });
}

test("hooks that run at the same time use each grant once, and the right grant", async () => {
  for (let round = 0; round < 5; round++) {
    const dir = folder();
    await folderStore(dir).grant("t42", grantFor("echo a"));
    await folderStore(dir).grant("t42", grantFor("echo b"));
    const calls = ["echo a", "echo b", "echo a", "echo b", "echo a", "echo b", "echo c", "echo c"];
    const outs = await Promise.all(calls.map((command) => runHookLater(dir, ask(command))));
    const allowedFor = calls.filter((_, index) => outs[index].includes("allow")).sort();
    assert.deepEqual(allowedFor, ["echo a", "echo b"]);
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".grant.")), []);
  }
});

test("a terminal ID with other characters is ignored", () => {
  const dir = folder();
  assert.equal(runHook(dir, "record", ask("ls"), "../x"), "");
  assert.deepEqual(readdirSync(dir), []);
});
