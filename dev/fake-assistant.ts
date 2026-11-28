import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { Logistics } from "../bridge/logistics.ts";
import { fakeGoals, fakeHc, fakePending } from "./fake-herd.ts";

const journalUrl = process.env.POSTBOX_JOURNAL_URL ?? "http://127.0.0.1:8461/journal";
const port = Number(process.env.FAKE_ASSISTANT_PORT ?? 8470);

async function writeJournal(entries: object[]) {
  await fetch(journalUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(entries) });
}

async function seedWhenEmpty() {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const existing = await (await fetch(journalUrl)).json();
      if (existing.length === 0) await writeJournal(JSON.parse(await readFile(new URL("seed.json", import.meta.url), "utf8")));
      return;
    } catch {
      await new Promise((done) => setTimeout(done, 200));
    }
  }
}

function replyTo(path: string, body: any) {
  if (path === "/hypervisor") return body.kind === "goal" ? `Fake h: I started o-made-up-new for "${body.text}".` : `Fake h: I got "${body.text}".`;
  if (path === "/chat") return `Fake assistant: I got "${body.text}".`;
  if (path === "/seen") return `Fake assistant: I marked the mail of ${body.id} as seen.`;
  return `Fake assistant: I got "${body.decision}" for ${body.id}.`;
}

const logistics = new Logistics(fakeHc((terminal, text) => writeJournal([{ type: "chat", body: { text: `Fake terminal ${terminal} got: ${text}` } }])), undefined, fakePending, undefined, 0, fakeGoals);

createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/logistics/agents") return res.writeHead(200).end(JSON.stringify(await logistics.agents()));
  const peek = req.url?.match(/^\/logistics\/agents\/([\w.-]{1,64})\/screen$/);
  if (req.method === "GET" && peek) {
    const screen = await logistics.peek(peek[1]);
    return screen ? res.writeHead(200).end(JSON.stringify(screen)) : res.writeHead(404).end();
  }
  if (req.method === "GET" && req.url === "/logistics") return res.writeHead(200).end(JSON.stringify(await logistics.list()));
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.method === "POST" && req.url === "/logistics/message") {
    const result = await logistics.message(JSON.parse(raw));
    return res.writeHead(result.code).end(JSON.stringify(result.error ? { error: result.error } : { ok: true }));
  }
  if (req.method === "POST" && req.url === "/logistics/answer") {
    const result = await logistics.answer(JSON.parse(raw));
    return res.writeHead(result.code).end(JSON.stringify(result.error ? { error: result.error } : { ok: true }));
  }
  res.writeHead(200).end("{}");
  await writeJournal([{ type: req.url === "/hypervisor" ? "hypervisor" : "chat", body: { text: replyTo(req.url ?? "", JSON.parse(raw)) } }]);
}).listen(port, "127.0.0.1", seedWhenEmpty);
