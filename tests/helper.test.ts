import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendWithHelper } from "../bridge/bridge.ts";

function helper(t: TestContext, source: string) {
  const folder = mkdtempSync(join(tmpdir(), "postbox-helper-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const executable = join(folder, "send.mjs");
  const receipt = join(folder, "receipt.json");
  writeFileSync(executable, `#!/usr/bin/env node\n${source}`, { mode: 0o700 });
  return { executable, receipt };
}

test("a helper receives EOF and the exact two arguments", { timeout: 5000 }, async (t) => {
  const { executable, receipt } = helper(t, `
import { writeFileSync } from "node:fs";
const timer = setTimeout(() => process.exit(9), 1500);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  clearTimeout(timer);
  writeFileSync(process.argv[2], JSON.stringify({ args: process.argv.slice(2), input }));
});
`);
  const message = 'Literal $HOME; $(exit 7) "text"\nnext line';
  await sendWithHelper(executable, receipt, message);
  assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), { args: [receipt, message], input: "" });
});

test("large helper output does not fail a successful send", { timeout: 5000 }, async (t) => {
  const { executable, receipt } = helper(t, `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], process.argv[3]);
process.stdout.write("o".repeat(2_000_000));
process.stderr.write("e".repeat(2_000_000));
`);
  await sendWithHelper(executable, receipt, "delivered");
  assert.equal(readFileSync(receipt, "utf8"), "delivered");
});

test("a nonzero helper exit rejects the send", async (t) => {
  const { executable } = helper(t, "process.exit(7);\n");
  await assert.rejects(sendWithHelper(executable, "assistant", "text"), /send helper failed: 7/);
});

test("a missing helper rejects the send", async (t) => {
  const { executable } = helper(t, "");
  rmSync(executable);
  await assert.rejects(sendWithHelper(executable, "assistant", "text"), { code: "ENOENT" });
});
