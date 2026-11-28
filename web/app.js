const GROUPS = [
  { key: "needs_you", label: "Needs you" },
  { key: "waiting", label: "Waiting on others" },
  { key: "done", label: "Done for you" },
  { key: "ignored", label: "Ignored" },
];
const VIEWS = ["triage", "approve", "logistics", "chat", "item"];

let data = null;
let editing = null;
let draft = "";
let problem = "";
let dialogs = null;
let agents = [];
let dialogProblem = "";
let dialogNote = "";
const choices = new Map();

const byId = (id) => document.getElementById(id);

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const GLYPHS = "#%/<>_=+01ABCDEFX";
const calm = matchMedia("(prefers-reduced-motion: reduce)");

function decode(node) {
  const label = node.dataset.label;
  if (!label || calm.matches || node.dataset.decoding) return;
  node.dataset.decoding = "1";
  let frame = 0;
  const frames = 8;
  const timer = setInterval(() => {
    frame += 1;
    const fixed = Math.floor((label.length * frame) / frames);
    node.textContent = [...label].map((char, index) => (index < fixed || char === " " ? char : GLYPHS[Math.floor(Math.random() * GLYPHS.length)])).join("");
    if (frame < frames) return;
    clearInterval(timer);
    node.textContent = label;
    delete node.dataset.decoding;
  }, 28);
}

function flash(node) {
  node.classList.remove("hit");
  void node.offsetWidth;
  node.classList.add("hit");
}

function button(className, text, onClick) {
  const node = make("button", className, text);
  node.type = "button";
  node.dataset.label = text;
  node.addEventListener("click", async (event) => {
    flash(node);
    decode(node);
    const work = onClick(event);
    if (!(work instanceof Promise)) return;
    node.classList.add("busy");
    node.disabled = true;
    try {
      await work;
    } finally {
      node.classList.remove("busy");
      node.disabled = false;
    }
  });
  node.addEventListener("animationend", () => node.classList.remove("hit"));
  node.addEventListener("pointerenter", (event) => { if (event.pointerType === "mouse") decode(node); });
  return node;
}

async function post(path, body) {
  try {
    await postJson(path, body);
    problem = "";
    return true;
  } catch (error) {
    problem = String(error.message ?? error);
    return false;
  } finally {
    await load();
  }
}

function problemNote() {
  return problem ? [make("p", "notice bad", problem)] : [];
}

function actionsFor(item) {
  return data.actions.filter((action) => item.action_ids.includes(action.id));
}

function openActions() {
  return data.actions.filter((action) => action.state === "proposed");
}

function seenControl(item, label) {
  if (!item.seen) return button("open", label, () => post(`/api/items/${item.id}/seen`));
  const tags = make("span", "seen");
  tags.append(make("span", "tag", "Seen"));
  if (item.seen_delivered === false) tags.append(make("span", "tag hot", "not delivered yet"));
  return tags;
}

function itemRow(item) {
  const row = make("div", "item");
  if (item.group === "needs_you") row.classList.add("urgent");
  const main = make("div", "main");
  main.append(make("div", "who", item.title), make("p", "sum", item.summary), make("p", "why", item.reason));
  const side = make("div", "side");
  const pending = actionsFor(item).filter((action) => action.state === "proposed").length;
  if (pending) side.append(make("span", "tag sig", `${pending} to approve`));
  const open = make("a", "open", "Open");
  open.href = `#item/${item.id}`;
  side.append(seenControl(item, "Mark seen"), open);
  row.append(main, side);
  return row;
}

function renderTriage() {
  const view = byId("v-triage");
  view.replaceChildren(...problemNote());
  for (const group of GROUPS) {
    const items = data.triage.filter((item) => item.group === group.key);
    const section = make("div", "group");
    const head = make("div", "ghead");
    head.append(make("h2", "", group.label), make("span", group.key === "needs_you" && items.length ? "tag hot" : "tag", String(items.length)));
    section.append(head);
    if (!items.length) section.append(make("div", "empty", "Nothing here"));
    for (const item of items) section.append(itemRow(item));
    view.append(section);
  }
}

function actionCard(action) {
  const card = make("article", `act ${action.state}`);
  const kind = make("div", "kind");
  kind.append(make("span", "tag sig", action.kind), make("span", "tag", action.state));
  if (action.delivered === false) kind.append(make("span", "tag hot", "not delivered yet"));
  card.append(kind, make("h3", "", action.summary));
  if (editing === action.id) {
    const area = make("textarea");
    area.value = draft;
    area.addEventListener("input", () => { draft = area.value; });
    card.append(area);
    const btns = make("div", "btns");
    btns.append(
      button("btn go", "Save and approve", async () => {
        const saved = await post(`/api/actions/${action.id}`, { decision: "edit", version: action.version, text: area.value });
        if (saved) editing = null;
        render();
      }),
      button("btn", "Cancel", () => { editing = null; render(); }),
    );
    card.append(btns);
    return card;
  }
  card.append(make("pre", "text", action.text));
  if (action.state === "proposed") {
    const btns = make("div", "btns");
    btns.append(
      button("btn go", action.kind === "reply" ? "Send" : "Approve", () => post(`/api/actions/${action.id}`, { decision: "approve", version: action.version })),
      button("btn", "Edit", () => { editing = action.id; draft = action.text; render(); }),
      button("btn no", "Reject", () => post(`/api/actions/${action.id}`, { decision: "reject", version: action.version })),
    );
    card.append(btns);
  }
  return card;
}

function renderApprove() {
  const view = byId("v-approve");
  const open = openActions();
  view.replaceChildren(make("div", "pend", `${open.length} waiting`), ...problemNote());
  const grid = make("div", "acts");
  for (const action of open) grid.append(actionCard(action));
  if (!open.length) view.append(make("div", "empty", "Nothing to approve"));
  view.append(grid);
}

const KIND_LABEL = { question: "question", permission: "permission", message: "waiting on you" };

function answerBlock(dialog) {
  const key = `${dialog.terminal}/${dialog.ref}`;
  const block = make("div", "q");
  const list = make("div", "opts");
  for (const option of dialog.options) {
    const pick = make("button", "opt", "");
    pick.type = "button";
    pick.append(make("b", "", `${option.number}. ${option.label}`), make("span", "", option.description));
    pick.classList.toggle("on", choices.get(key) === option.label);
    pick.addEventListener("click", () => { choices.set(key, option.label); renderLogistics(); });
    list.append(pick);
  }
  const own = make("input", "other");
  own.placeholder = dialog.options.length ? "Or write your own answer" : "Write your answer";
  own.setAttribute("aria-label", "Your answer");
  const chosen = choices.get(key);
  if (chosen && !dialog.options.some((option) => option.label === chosen)) own.value = chosen;
  own.addEventListener("input", () => {
    if (own.value.trim()) choices.set(key, own.value);
    else choices.delete(key);
    list.querySelectorAll(".opt").forEach((node) => node.classList.remove("on"));
  });
  if (dialog.manyQuestions) block.append(make("p", "notice", "This dialog has more than one question. The page shows the first. Write all your answers."));
  block.append(list, own);
  const btns = make("div", "btns");
  btns.append(button("btn go", "Send answer", () => {
    const text = choices.get(key) ?? "";
    if (!text.trim()) {
      dialogProblem = "Pick or write an answer first.";
      renderLogistics();
      return;
    }
    return answer({ terminal: dialog.terminal, ref: dialog.ref, text });
  }));
  block.append(btns);
  return block;
}

function denyButton(dialog) {
  return button("btn no", "Deny", () => answer({ terminal: dialog.terminal, ref: dialog.ref, permission: "deny" }));
}

function noCommandNote(dialog) {
  if (dialog.startedBeforeHooks) return "This agent started before Allow was set up. Restart it to use Allow. To allow this prompt, go to the terminal.";
  return "Postbox can allow only a shell (Bash) command that its hook recorded. This prompt has no such record. To allow it, go to the terminal.";
}

function permissionButtons(dialog) {
  const btns = make("div", "btns");
  if (dialog.command) {
    btns.append(button("btn go", "Review the exact command", () => showCommand(dialog)), denyButton(dialog));
    return btns;
  }
  btns.append(denyButton(dialog), make("p", "notice", noCommandNote(dialog)));
  return btns;
}

const MARK_NAMES = { "\t": "tab", "\r": "CR", "\u00a0": "no-break space" };

function markedCommand(text) {
  const block = make("pre", "text full exact");
  let plain = "";
  const flush = () => { if (plain) block.append(plain); plain = ""; };
  for (const char of text) {
    if (char === "\n") {
      flush();
      block.append(make("span", "mark", "↵ new line"), "\n");
    } else if (/^[\x20-\x7e]$/.test(char)) {
      plain += char;
    } else {
      flush();
      const code = char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      block.append(make("span", "mark", MARK_NAMES[char] ?? `U+${code}`));
    }
  }
  flush();
  return block;
}

function hasHiddenParts(text) {
  return /[^\x20-\x7e]/.test(text);
}

function popout(label, title, ...content) {
  const shade = make("div", "shade");
  const panel = make("div", "popout");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", label);
  const head = make("div", "pophead");
  const close = button("btn", "Close", () => shade.remove());
  head.append(make("h3", "", title), close);
  panel.append(head, ...content);
  shade.append(panel);
  shade.addEventListener("click", (event) => { if (event.target === shade) shade.remove(); });
  document.addEventListener("keydown", function onKey(event) {
    if (event.key !== "Escape") return;
    shade.remove();
    document.removeEventListener("keydown", onKey);
  });
  document.body.append(shade);
  close.focus();
  return shade;
}

function showFullScreen(dialog) {
  popout(`Full screen of ${dialog.terminal}`, dialog.terminal, make("pre", "text full", dialog.fullScreen));
}

function showCommand(dialog) {
  const { text, cwd, description } = dialog.command;
  const notes = [make("p", "why", `${dialog.terminal} asks to run this command. This is the exact command from the agent's hook, not the screen text.`)];
  if (description) notes.push(make("p", "sum", `The agent says: ${description}`));
  if (cwd) notes.push(make("p", "sum", `Folder: ${cwd}`));
  if (hasHiddenParts(text)) notes.push(make("p", "notice bad", "This command has characters that a screen can hide. Each one shows as a marked box."));
  const btns = make("div", "btns");
  let shade;
  btns.append(
    button("btn go", "Allow once", () => { shade.remove(); return answer({ terminal: dialog.terminal, ref: dialog.ref, permission: "allow" }); }),
    button("btn no", "Deny", () => { shade.remove(); return answer({ terminal: dialog.terminal, ref: dialog.ref, permission: "deny" }); }),
  );
  shade = popout(`Exact command from ${dialog.terminal}`, "Review the exact command", ...notes, markedCommand(text), make("p", "sum", `${[...text].length} characters`), btns);
}

function screenAbove(dialog) {
  if (dialog.kind !== "question" || !dialog.options.length) return dialog.screen;
  const lines = dialog.screen.split("\n");
  const first = lines.findIndex((line) => /^\s*(?:❯\s*)?\d{1,2}\.\s/.test(line));
  return first > 0 ? lines.slice(0, first).join("\n").trim() : dialog.screen;
}

function dialogCard(dialog) {
  const card = make("article", "act dialog");
  const kind = make("div", "kind");
  kind.append(make("span", dialog.kind === "permission" ? "tag hot" : "tag sig", KIND_LABEL[dialog.kind]), make("span", "tag", dialog.role || "agent"));
  card.append(kind, make("h3", "", dialog.terminal));
  if (dialog.title) card.append(make("p", "why", dialog.title));
  if (dialog.decision) card.append(make("p", "sum", dialog.decision));
  card.append(make("pre", "text", screenAbove(dialog)), button("link-to", "Show the full screen", () => showFullScreen(dialog)));
  card.append(dialog.kind === "permission" ? permissionButtons(dialog) : answerBlock(dialog));
  return card;
}

async function answer(body) {
  try {
    await postJson("/api/logistics/answer", body);
    dialogProblem = "";
    dialogNote = `Answer sent to ${body.terminal}.`;
  } catch (error) {
    dialogProblem = String(error.message ?? error);
    dialogNote = "";
  }
  await loadDialogs();
}

function ago(ms) {
  if (!ms) return "";
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

const STATE_TAG = { blocked: "tag hot", working: "tag sig" };

const FILTERS = [
  { key: "all", label: "All", keep: () => true },
  { key: "waiting", label: "Waiting on you", keep: (agent) => agent.waiting },
  { key: "working", label: "Working", keep: (agent) => agent.state === "working" },
];
const QUIET_MS = 24 * 60 * 60 * 1000;
const peeks = new Map();
const drafts = new Map();
const sentNotes = new Map();
let agentFilter = "all";
let showQuiet = false;

function rank(agent) {
  if (agent.waiting) return 0;
  if (agent.state === "working") return 1;
  return 2;
}

function isQuiet(agent) {
  return !agent.waiting && agent.state !== "working" && Boolean(agent.since) && Date.now() - agent.since > QUIET_MS;
}

function agentTree(list) {
  const names = new Set(list.map((agent) => agent.terminal));
  const children = new Map();
  for (const agent of list) {
    const parent = names.has(agent.parent) ? agent.parent : "";
    children.set(parent, [...(children.get(parent) ?? []), agent]);
  }
  const ordered = [];
  const walk = (parent, depth) => {
    const kids = (children.get(parent) ?? []).sort((a, b) => rank(a) - rank(b) || (b.since ?? 0) - (a.since ?? 0));
    for (const agent of kids) {
      ordered.push({ agent, depth });
      walk(agent.terminal, depth + 1);
    }
  };
  walk("", 0);
  return ordered;
}

function goalCard(goal) {
  const card = make("div", "goal");
  if (goal.state) card.append(make("p", "goal-state", goal.state));
  if (goal.open.length) {
    const list = make("ul", "goal-open");
    for (const item of goal.open) list.append(make("li", "", item));
    card.append(list);
  }
  return card;
}

async function loadPeek(name) {
  peeks.set(name, { text: "Loading" });
  renderLogistics();
  try {
    const response = await fetch(`/api/agents/${encodeURIComponent(name)}/screen`);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `error ${response.status}`);
    if (peeks.has(name)) peeks.set(name, { text: body.screen || "(empty screen)", time: Date.now() });
  } catch (error) {
    if (peeks.has(name)) peeks.set(name, { text: String(error.message ?? error), bad: true });
  }
  renderLogistics();
}

function peekBlock(name) {
  const peek = peeks.get(name);
  const block = make("div", "peek");
  const bar = make("div", "peek-bar");
  bar.append(make("span", "tag", peek.time ? `screen // ${ago(peek.time)}` : "screen"));
  const again = make("button", "btn", "Refresh");
  again.type = "button";
  again.addEventListener("click", () => loadPeek(name));
  bar.append(again);
  block.append(bar, make("pre", peek.bad ? "peek-text bad" : "peek-text", peek.text));
  return block;
}

function messageForm(agent) {
  const form = make("form", "hv-form agent-msg");
  const input = make("input", "hv-input");
  input.placeholder = `Message ${agent.terminal}`;
  input.setAttribute("aria-label", `Message to ${agent.terminal}`);
  input.maxLength = 2000;
  input.value = drafts.get(agent.terminal) ?? "";
  input.addEventListener("input", () => drafts.set(agent.terminal, input.value));
  const button = make("button", "btn go", "Send");
  form.append(input, button);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    button.disabled = true;
    try {
      await postJson(`/api/agents/${encodeURIComponent(agent.terminal)}/message`, { text: input.value });
      drafts.delete(agent.terminal);
      sentNotes.set(agent.terminal, { text: "Sent. The agent gets it as your message.", bad: false });
    } catch (error) {
      sentNotes.set(agent.terminal, { text: String(error.message ?? error), bad: true });
    }
    input.blur();
    renderLogistics();
  });
  return form;
}

function messageBlock(agent) {
  const block = make("div", "agent-msg-block");
  if (agent.state === "blocked") block.append(make("p", "why", "This agent has an open prompt. Answer it in its question card below."));
  else block.append(messageForm(agent));
  const note = sentNotes.get(agent.terminal);
  if (note) block.append(make("p", note.bad ? "compose-note bad" : "compose-note", note.text));
  return block;
}

function agentRow(agent, depth = 0, peekable = false) {
  const row = make("li", depth ? "agent child" : "agent");
  row.style.setProperty("--depth", String(Math.min(depth, 3)));
  const head = make("div", "kind");
  head.append(make("span", STATE_TAG[agent.state] ?? "tag", agent.waiting && agent.state !== "blocked" ? "waiting on you" : agent.state), make("span", "tag", agent.role || "agent"));
  if (agent.since) head.append(make("span", "tag", ago(agent.since)));
  const name = make(peekable ? "button" : "b", peekable ? "agent-name" : "", agent.terminal);
  if (peekable) {
    name.type = "button";
    name.setAttribute("aria-expanded", String(peeks.has(agent.terminal)));
    name.addEventListener("click", () => {
      if (peeks.has(agent.terminal)) {
        peeks.delete(agent.terminal);
        sentNotes.delete(agent.terminal);
        renderLogistics();
      } else loadPeek(agent.terminal);
    });
  }
  row.append(head, name);
  if (agent.doing || agent.title) row.append(make("p", "why", agent.doing || agent.title));
  if (agent.parent && !depth) row.append(make("p", "under", `under ${agent.parent}`));
  if (agent.goal) row.append(goalCard(agent.goal));
  if (peekable && peeks.has(agent.terminal)) row.append(peekBlock(agent.terminal), messageBlock(agent));
  return row;
}

function filterBar(counts) {
  const bar = make("div", "filters");
  for (const filter of FILTERS) {
    const chip = make("button", agentFilter === filter.key ? "chip on" : "chip", `${filter.label} ${counts[filter.key]}`);
    chip.type = "button";
    chip.setAttribute("aria-pressed", String(agentFilter === filter.key));
    chip.addEventListener("click", () => { agentFilter = filter.key; renderLogistics(); });
    bar.append(chip);
  }
  return bar;
}

function agentsBlock() {
  const block = make("section", "agents");
  const counts = Object.fromEntries(FILTERS.map((filter) => [filter.key, agents.filter(filter.keep).length]));
  block.append(make("div", "pend", `${agents.length} agents // tap a name to see its screen and message it`), filterBar(counts));
  const keep = FILTERS.find((filter) => filter.key === agentFilter).keep;
  const shown = agentTree(agents).filter(({ agent }) => keep(agent));
  const quiet = shown.filter(({ agent }) => isQuiet(agent));
  const visible = showQuiet ? shown : shown.filter(({ agent }) => !isQuiet(agent));
  const list = make("ul", "agent-list");
  for (const { agent, depth } of visible) list.append(agentRow(agent, agentFilter === "all" ? depth : 0, true));
  block.append(visible.length ? list : make("div", "empty", "No agents"));
  if (quiet.length) {
    const fold = make("button", "btn fold", showQuiet ? `Hide ${quiet.length} quiet for 1 day or more` : `Show ${quiet.length} quiet for 1 day or more`);
    fold.type = "button";
    fold.addEventListener("click", () => { showQuiet = !showQuiet; renderLogistics(); });
    block.append(fold);
  }
  return block;
}

let hvPanel = null;
const hvScroll = { atNewest: true, offset: 0 };

function hvForm(kind, placeholder, label, buttonText) {
  const form = make("form", "hv-form");
  const input = make(kind === "goal" ? "textarea" : "input", "hv-input");
  input.placeholder = placeholder;
  input.setAttribute("aria-label", label);
  form.append(input, make("button", kind === "goal" ? "btn" : "btn go", buttonText));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    hvScroll.atNewest = true;
    if (await post("/api/hypervisor", { kind, text: input.value })) input.value = "";
    hvPanel.querySelector(".compose-note")?.remove();
    if (problem) form.after(make("p", "compose-note", problem));
  });
  return form;
}

function buildHypervisor() {
  hvPanel = make("section", "hv");
  hvPanel.setAttribute("aria-label", "Coordinator");
  const goal = make("details", "hv-goal");
  goal.append(make("summary", "", "New goal"), make("p", "why", "The coordinator assigns your goal to an agent and tells you which one."), hvForm("goal", "Your goal, in your words", "New goal", "Start goal"));
  const log = make("div", "log hv-log");
  log.addEventListener("scroll", () => {
    if (!log.clientHeight) return;
    hvScroll.offset = log.scrollTop;
    hvScroll.atNewest = isNearNewest(log);
  });
  new ResizeObserver(placeHypervisorLog).observe(log);
  hvPanel.append(make("div", "pend", "Agent coordinator"), make("div", "hv-status"), log, hvForm("chat", "Message the coordinator", "Message to the coordinator", "Send"), goal);
}

function renderHypervisor() {
  if (!hvPanel) buildHypervisor();
  const h = agents.find((agent) => agent.role === "hypervisor");
  const status = hvPanel.querySelector(".hv-status");
  status.replaceChildren(h ? agentRow(h) : make("div", "empty", "No coordinator is running"));
  const log = hvPanel.querySelector(".hv-log");
  const messages = data?.hypervisor ?? [];
  log.replaceChildren(...messages.map((message) => {
    const bubble = make("div", message.from === "h" ? "msg bot" : "msg me");
    const who = message.from === "h" ? "Coordinator" : message.kind === "goal" ? "You // new goal" : "You";
    bubble.append(make("span", "by", message.from === "h" || message.delivered ? who : `${who} // not delivered yet`), document.createTextNode(message.text));
    return bubble;
  }));
  log.hidden = !messages.length;
  return hvPanel;
}

function placeHypervisorLog() {
  const log = hvPanel.querySelector(".hv-log");
  if (hvScroll.atNewest) scrollToNewest(log);
  else log.scrollTop = hvScroll.offset;
}

function renderLogistics() {
  const view = byId("v-logistics");
  if (dialogs === null) {
    view.replaceChildren(make("div", "empty", dialogProblem || "Loading"));
    return;
  }
  const head = make("div", "pend", `${dialogs.length} open // agents waiting on you`);
  const notes = dialogProblem ? [make("p", "notice bad", dialogProblem)] : dialogNote ? [make("p", "notice", dialogNote)] : [];
  const grid = make("div", "acts");
  for (const dialog of dialogs) grid.append(dialogCard(dialog));
  const sideOffset = view.querySelector(".lg-side")?.scrollTop ?? 0;
  const side = make("div", "lg-side");
  side.append(agentsBlock(), head, ...notes, dialogs.length ? grid : make("div", "empty", "No agent is waiting on you"));
  view.replaceChildren(renderHypervisor(), side);
  side.scrollTop = sideOffset;
  placeHypervisorLog();
}

function isTyping() {
  const classes = document.activeElement?.classList;
  return Boolean(classes?.contains("other") || classes?.contains("hv-input"));
}

async function loadDialogs() {
  try {
    const response = await fetch("/api/logistics");
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `error ${response.status}`);
    dialogs = await response.json();
    const listed = await fetch("/api/agents");
    if (listed.ok) agents = await listed.json();
  } catch (error) {
    dialogProblem = String(error.message ?? error);
  }
  byId("n-logistics").textContent = dialogs ? dialogs.length : "?";
  if (!isTyping()) renderLogistics();
}

function buildChat() {
  const form = make("form", "compose");
  const input = make("input");
  input.placeholder = "Ask the assistant";
  input.setAttribute("aria-label", "Message");
  form.append(input, make("button", "", "Send"));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    if (await post("/api/chat", { text: input.value })) input.value = "";
    form.querySelector(".compose-note")?.remove();
    if (problem) form.after(make("p", "compose-note", problem));
  });
  const wrap = make("div", "chatwrap");
  const log = make("div", "log");
  keepNewestInViewOnResize(log);
  wrap.append(log, form);
  byId("v-chat").replaceChildren(wrap);
}

function renderChat() {
  const log = byId("v-chat").querySelector(".log");
  const bubbles = data.chat.map((message) => {
    const bubble = make("div", message.from === "assistant" ? "msg bot" : "msg me");
    const by = message.from === "assistant" ? "Assistant" : message.delivered ? "You" : "You // not delivered yet";
    bubble.append(make("span", "by", by), document.createTextNode(message.text));
    return bubble;
  });
  const nearBottom = isNearNewest(log);
  const count = log.childElementCount;
  log.replaceChildren(...bubbles);
  const sentByMe = bubbles.length > count && data.chat.at(-1)?.from !== "assistant";
  if (nearBottom || count === 0 || sentByMe) scrollToNewest(log);
}

function keepNewestInViewOnResize(log) {
  let atNewest = true;
  log.addEventListener("scroll", () => { atNewest = isNearNewest(log); });
  new ResizeObserver(() => { if (atNewest) scrollToNewest(log); }).observe(log);
}

function isNearNewest(log) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

function scrollToNewest(log) {
  log.scrollTop = log.scrollHeight;
}

function renderItem(id) {
  const view = byId("v-item");
  const item = data.triage.find((entry) => entry.id === id);
  const detail = make("div", "detail");
  const back = make("a", "back", "< Back");
  back.href = "#triage";
  detail.append(back);
  if (!item) {
    detail.append(make("div", "empty", "Item not found"));
    view.replaceChildren(detail);
    return;
  }
  const note = make("div", "asst");
  note.append(make("b", "", "Assistant"), make("p", "", item.summary), make("p", "", item.reason));
  const seenRow = make("div", "seenrow");
  seenRow.append(seenControl(item, "Mark as seen"));
  detail.append(make("h2", "", item.title), note, seenRow, ...problemNote(), make("div", "sec", "Actions"));
  const grid = make("div", "acts");
  for (const action of actionsFor(item)) grid.append(actionCard(action));
  detail.append(grid);
  view.replaceChildren(detail);
}

function route() {
  const [name, id] = location.hash.slice(1).split("/");
  return { view: VIEWS.includes(name) ? name : "triage", id };
}

let shownView = null;

function render() {
  if (!data) return;
  const { view, id } = route();
  byId("sys").textContent = data.updated ? `SYS // ONLINE // UPDATED ${new Date(data.updated).toLocaleString()}` : "SYS // ONLINE // NO ENTRIES YET";
  byId("n-triage").textContent = data.triage.filter((item) => item.group === "needs_you").length;
  byId("n-approve").textContent = openActions().length;
  for (const name of VIEWS) {
    byId(`v-${name}`).classList.toggle("on", name === view);
    const tab = byId(`tab-${name}`);
    if (tab) tab.toggleAttribute("aria-current", name === view || (view === "item" && name === "triage"));
    if (tab && tab.hasAttribute("aria-current")) tab.setAttribute("aria-current", "page");
  }
  renderTriage();
  renderApprove();
  renderChat();
  if (!isTyping()) renderLogistics();
  if (view === "chat" && shownView !== "chat") scrollToNewest(byId("v-chat").querySelector(".log"));
  shownView = view;
  if (view === "item") renderItem(id);
}

const toBytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toText = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function postJson(path, body = {}) {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `error ${response.status}`);
  return response.json();
}

async function registerPasskey(code) {
  const options = await postJson("/auth/register/options", { code });
  const credential = await navigator.credentials.create({
    publicKey: { ...options, challenge: toBytes(options.challenge), user: { ...options.user, id: toBytes(options.user.id) } },
  });
  const response = credential.response;
  await postJson("/auth/register", {
    code,
    id: credential.id,
    clientDataJSON: toText(response.clientDataJSON),
    authenticatorData: toText(response.getAuthenticatorData()),
    publicKey: toText(response.getPublicKey()),
    publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
  });
}

async function unlockWithPasskey() {
  const options = await postJson("/auth/login/options");
  const credential = await navigator.credentials.get({
    publicKey: { ...options, challenge: toBytes(options.challenge), allowCredentials: options.allowCredentials.map((item) => ({ ...item, id: toBytes(item.id) })) },
  });
  const response = credential.response;
  await postJson("/auth/login", {
    id: credential.id,
    clientDataJSON: toText(response.clientDataJSON),
    authenticatorData: toText(response.authenticatorData),
    signature: toText(response.signature),
  });
}

function showLock(hasPasskey, lockProblem = "") {
  byId("sys").textContent = "SYS // LOCKED";
  document.querySelector(".tabs").hidden = true;
  const panel = make("div", "detail");
  panel.append(make("h2", "", hasPasskey ? "Locked" : "Set up"));
  const note = make("div", "asst");
  note.append(make("b", "", "Passkey"), make("p", "", hasPasskey ? "Unlock with your passkey." : "Register a passkey for this page. You do this one time."));
  panel.append(note);
  if (lockProblem) panel.append(make("p", "notice bad", lockProblem));
  const slot = make("div", "slot");
  const code = make("input");
  if (!hasPasskey) {
    code.setAttribute("aria-label", "Enrollment code");
    code.placeholder = "Enrollment code from the server";
    code.autocomplete = "off";
    slot.append(code);
  }
  slot.append(button("btn go", hasPasskey ? "Unlock" : "Register passkey", async () => {
    try {
      await (hasPasskey ? unlockWithPasskey() : registerPasskey(code.value.trim()));
      location.reload();
    } catch (error) {
      showLock(hasPasskey, String(error.message ?? error));
    }
  }));
  panel.append(slot);
  const main = document.querySelector("main");
  main.replaceChildren(panel);
}

function isEditing() {
  return editing !== null && document.activeElement?.tagName === "TEXTAREA";
}

async function load() {
  if (isEditing()) return true;
  const response = await fetch("/api/state");
  if (response.status === 401) {
    const status = await (await fetch("/auth/status")).json();
    showLock(status.passkey);
    return false;
  }
  data = await response.json();
  render();
  return true;
}

buildChat();
document.addEventListener("touchstart", () => {}, { passive: true });
window.addEventListener("hashchange", render);
async function signOutEverywhere() {
  await postJson("/auth/sign-out-everywhere");
  location.reload();
}

load().then((open) => {
  if (!open) return;
  const signOut = document.getElementById("sign-out");
  signOut.hidden = false;
  signOut.addEventListener("click", signOutEverywhere);
  loadDialogs();
  setInterval(load, 10_000);
  setInterval(loadDialogs, 10_000);
});
