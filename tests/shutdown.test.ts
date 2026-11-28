import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`the server exits promptly on ${signal}`, { timeout: 5000 }, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), "postbox-stop-"));
    const child = spawn(process.execPath, ["src/main.ts"], {
      env: {
        ...process.env,
        POSTBOX_DEV_NO_AUTH: "1",
        POSTBOX_JOURNAL: join(folder, "journal.db"),
        POSTBOX_ENROLL_FILE: join(folder, "enroll"),
        POSTBOX_PAGE: "127.0.0.1:0",
        POSTBOX_JOURNAL_API: "127.0.0.1:0",
        POSTBOX_ASSISTANT: "127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      rmSync(folder, { recursive: true, force: true });
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    while (!output.includes("postbox started")) {
      assert.equal(child.exitCode, null, "server exited before startup");
      await delay(10);
    }
    const start = performance.now();
    child.kill(signal);
    const [code, exitSignal] = await exited;
    assert.equal(code, 0);
    assert.equal(exitSignal, null);
    assert.ok(performance.now() - start < 2000, "shutdown took at least two seconds");
  });
}
