# Postbox

Postbox brings assistant updates, approvals, chat, and agent status into one web app.
Use it to review tasks, approve actions, and send messages to your agents.

- The app keeps a SQLite journal. The assistant writes entries to it through the journal socket.
- The page reads the journal. A decision or a chat message goes into the journal and to the assistant through the bridge.
- If the bridge does not answer, the entry stays "not delivered". The app tries again each 15 seconds.
- The bridge in `bridge/` keeps each request in its own SQLite outbox. It sends each one as a message to the assistant terminal with a user-supplied send helper, and tries again until the send succeeds.

## Access

- In production, the page, the journal API, and the bridge listen on Unix sockets. Each socket has mode 600 in a folder with mode 700. Only the user that runs Postbox can connect.
- A process of that same user can already send text to the assistant terminal with a user-supplied send helper. The sockets do not try to stop it.
- Tailscale Serve proxies the page socket. The page needs the Tailscale login in `POSTBOX_LOGIN` and a passkey session.
- The page refuses a request with no valid `X-Forwarded-For` address. Serve treats a request from the host to itself as the host owner. So, while no passkey exists, the page also refuses an address in `POSTBOX_OWN_ADDRS`. After enrollment, the host can open the page, but each data route still needs the passkey.
- A write must come from the exact `POSTBOX_ORIGIN` and have a JSON content type.
- First passkey: at start, with no passkey, the app writes a one-time code to `POSTBOX_ENROLL_FILE`. It makes a new file with mode 600 and refuses a link. The page asks for that code. After one passkey exists, registration is closed and the file is removed.
- A sign-in lasts 7 days. The server keeps only a hash of each sign-in token, in the database, so a restart or a deploy does not sign you out. "Sign out everywhere" in the page header ends every sign-in.

## Retention

- The app removes journal entries after 30 days if they are no longer current: chat, `remove` and `answer` entries, older versions of an item or action, and decisions for an older action version. Entries that are not delivered stay.
- The bridge removes the text of a sent message after 7 days. It keeps the journal ID so a retry does not send it twice.

## Run a demo

The demo uses fake data and fake agents. It needs no agent tools.
Install Podman or Docker. Run these commands from the repository root:

```bash
podman build -t postbox-demo -f Containerfile .
podman run --rm --name postbox-demo -p 127.0.0.1:8000:8000 postbox-demo
```

Open `http://localhost:8000` in a browser. The demo has no login checks.
The container stores demo data until it stops. Run `podman stop postbox-demo` in another terminal to stop it.
For Docker, replace `podman` with `docker` in each command.

## Run with real agents

Use Node 26.12.1 or newer. Postbox needs no npm packages.
The permission hook needs Python 3.11 or newer.

Install `hc` from [herdr-core](https://github.com/herdrdev/herdr-core) for real-agent support.
The `hc send` command belongs to that package. This repository does not install it.
The bridge also needs a send helper that you must supply. Neither Postbox nor the hc package includes that helper.
Set `BRIDGE_SEND` to its executable path.

The helper must meet this contract:

- Accept exactly two arguments: the destination terminal name and the complete message text.
- Read the message from the second argument. The bridge connects standard input to an empty source that returns EOF.
- Treat the message as data. The bridge invokes the executable directly, without a shell.
- Exit with code 0 only after it sends the message successfully.
- Exit with a nonzero code if it cannot send the message. The bridge keeps the request and retries it.
- Finish each call. The bridge waits for the helper to exit before it sends the next request.

The bridge ignores helper output. A failure after delivery can cause a duplicate on retry.
The bridge also needs `hc` on `PATH` and running assistant terminals.
The Logistics tab also needs the hc agent API. It reads state files under `$XDG_STATE_HOME/hc` or `$HOME/.local/state/hc`.
The demo replaces these parts with fake agents.

Set up the external hc tool and its `assistant` and `h` terminals before you start the bridge.
Add [the assistant instructions](docs/assistant-rule.md) to your assistant setup.
The Seen action expects the separate HEY CLI and an assistant with mail access.

The commands below need a Linux login session with `XDG_RUNTIME_DIR` set.
Replace the example login, origin, and host addresses with your values.
Configure Tailscale Serve to proxy the page socket at that exact HTTPS origin.
The proxy must supply the Tailscale login and forwarded client address headers.
Keep the journal and bridge sockets private.

Run the page server in one terminal:

```bash
umask 077
mkdir -p "$HOME/.local/share/postbox" "$XDG_RUNTIME_DIR/postbox"
chmod 700 "$HOME/.local/share/postbox" "$XDG_RUNTIME_DIR/postbox"
POSTBOX_JOURNAL=$HOME/.local/share/postbox/journal.db \
POSTBOX_PAGE=$XDG_RUNTIME_DIR/postbox/page.sock \
POSTBOX_JOURNAL_API=$XDG_RUNTIME_DIR/postbox/journal.sock \
POSTBOX_ASSISTANT=$XDG_RUNTIME_DIR/postbox/bridge.sock \
POSTBOX_ENROLL_FILE=$HOME/.local/share/postbox/enroll-code \
POSTBOX_LOGIN=you@example.com POSTBOX_ORIGIN=https://postbox.example.ts.net:8460 \
POSTBOX_OWN_ADDRS=100.64.0.1,fd7a:115c:a1e0::1 \
node src/main.ts
```

Run the bridge in a second terminal:

```bash
BRIDGE_LISTEN=$XDG_RUNTIME_DIR/postbox/bridge.sock BRIDGE_OUTBOX=$HOME/.local/share/postbox/outbox.db \
BRIDGE_SEND=/absolute/path/to/your-send-helper \
ASSISTANT_TERMINAL=assistant node bridge/bridge.ts
```

Read the enrollment code from `POSTBOX_ENROLL_FILE`. Open the configured HTTPS origin from another tailnet device.
Register a passkey with that code.

| Variable | Meaning |
|---|---|
| `POSTBOX_JOURNAL` | Path of the SQLite journal |
| `POSTBOX_PAGE`, `POSTBOX_JOURNAL_API`, `POSTBOX_ASSISTANT` | Page listener, journal listener, and bridge address. An absolute path is a Unix socket. `host:port` is TCP, for tests and the demo |
| `POSTBOX_ENROLL_FILE` | File for the one-time enrollment code |
| `POSTBOX_LOGIN` | The only Tailscale login that can open the page |
| `POSTBOX_OWN_ADDRS` | Comma list of the host's own tailnet addresses, v4 and v6 |
| `POSTBOX_ORIGIN` | The exact page origin that the browser sees. The passkey is bound to its host name |
| `POSTBOX_DEV_NO_AUTH` | `1` turns off the login, origin, and passkey checks. Use it only in the local demo |
| `BRIDGE_SEND` | Executable path of the send helper that you supply |
| `BRIDGE_LISTEN`, `BRIDGE_OUTBOX`, `ASSISTANT_TERMINAL` | Bridge socket, outbox file, and hc terminal name (default `assistant`) |
| `HYPERVISOR_TERMINAL` | hc terminal name of the coordinator (default `h`) |
| `BRIDGE_PENDING_DIR` | Folder of the hook records for Allow. Without it, Postbox offers only Deny |
| `BRIDGE_HOOKS_SINCE_MS` | Time in Unix milliseconds when the hooks went into the settings. A prompt from an agent that started before this time gets a note to restart the agent |

## Journal API (for the assistant)

Use the journal socket, for example `curl --unix-socket <journal socket> http://postbox/journal`.

- `GET /journal?after=<id>` gives the entries after that ID.
- `GET /journal/<id>` gives one entry.
- `POST /journal` takes one entry or a list: `{"type": "triage" | "action" | "chat" | "remove", "body": {...}}`.

| Type | Body |
|---|---|
| `triage` | `id`, `group` (`needs_you`, `waiting`, `done`, `ignored`), `title`, `summary`, `reason`, `action_ids` |
| `action` | `id`, `kind` (`reply`, `archive`, `unsubscribe`, `calendar`, `other`), `summary`, `text`, `state` |
| `chat` | `text` |
| `hypervisor` | `text`: a reply from the coordinator `h` to the user |
| `remove` | `id`: the item or action leaves the page |

A later entry with the same `id` replaces the earlier one.

## Requests to the assistant

- `POST /decision` with `journal_id`, `time`, `id`, `version`, `decision` (`approve`, `reject`, `edit`), and `text` for an edit.
- `POST /chat` with `journal_id`, `time`, `text`.
- `POST /hypervisor` with `journal_id`, `time`, `kind` (`chat` or `goal`), `text`. The bridge sends it to the coordinator terminal, not to the assistant.
- `GET /logistics/agents` lists the hc agents. An agent with a `state` label that points to a `state.md` under the hc state folder also gets its `State:` line and open items.
- `GET /logistics/agents/<name>/screen` gives the last 40 lines of that agent's screen. It sends nothing to the agent.
- `POST /logistics/message` with `journal_id`, `terminal`, `text`: the bridge sends the text to that agent with `hc send`, marked as the user's. It refuses an agent with an open prompt (409) and a journal ID that it already sent (409).
- `POST /seen` with `journal_id`, `time`, `id`: mark the mail of that triage item as seen. The page refuses a second request for the same item with 409. The item then shows "Seen".
- `version` is the journal ID of the action entry that the page showed. The app refuses a decision for an older version with 409.
- Limits: chat text 4000 characters, edit text 8000 characters. Longer text gets 400 and does not reach the journal.
- The bridge sends no edit text to the terminal. Its message names the journal entries for the action version and the new text.

## Logistics tab

The coordinator manages other agents. Its API role is `hypervisor`. An owner is an agent responsible for one goal.

The Logistics tab has three parts: the coordinator panel, all agents, and the agents that wait on the user.

- Coordinator panel: the status of the agent with role `hypervisor`, the user's thread with it, a message box, and a "New goal" form.
- The page sends `POST /api/hypervisor` with `kind` (`chat` or `goal`) and `text`. The app writes a `hypervisor` journal entry from source `app`. The bridge sends it with a user-supplied send helper to `HYPERVISOR_TERMINAL`. A goal message tells the coordinator to start an owner for it.
- The coordinator replies with a `hypervisor` journal entry. The page shows the thread.
- All agents: the bridge runs `hc ls` and `hc get` for each terminal. The page shows the name, role, state, current work, time since the last change, and the parent agent. It shows no command line and no folder.

- The bridge runs `hc ls` and `hc get` to find terminals that are `blocked` with kind `question` or `permission`, or that have a `decision` label. It runs `hc read` and shows the dialog part of the screen. No agent passes the questions or the answers on.
- The page sends `POST /api/logistics/answer` with `terminal`, `ref`, and `text` or `permission`. `ref` is a hash of the dialog that the page showed. The bridge reads the dialog again. If it changed, the bridge refuses with 409 and does nothing.
- The app writes each answer to the journal as an `answer` entry from source `app` before it goes to the bridge. The journal API cannot write that type. The message to the agent names this entry, so the agent can check that the answer came from the page.
- Question: the bridge presses Esc to close the dialog, then sends the user's answer as one line with `hc send`.
- Permission prompt: "Deny" presses Esc and tells the agent. "Allow once" is only in the "Review the exact command" pop-out. See [Allow](#allow).
- "Show the full screen" opens a pop-out with the whole screen that the bridge read.
- `ref` is a hash of the whole screen that the bridge read, not only the shown part. The bridge answers one terminal at a time. It uses each `ref` and each journal ID for one answer only. It keeps them in the outbox database, so a restart does not reset them.
- Open decision label without a dialog: the bridge sends the answer as one line.
- Answer text has 1 to 2000 characters. The bridge changes control characters and line breaks to spaces.
- The bridge needs `hc` on its `PATH`.

| Bridge route | Meaning |
|---|---|
| `GET /logistics` | The open dialogs |
| `GET /logistics/agents` | All agents and their status |
| `POST /logistics/answer` | `terminal`, `ref`, `journal_id`, and `text` or `permission` (`allow` or `deny`) |

## Allow

The screen text of a permission prompt can hide part of a crafted command. So Allow uses the exact command from a Claude Code hook, not the screen. Allow never presses "Yes" in the terminal.

- `hook/permission-hook.sh record` runs on the `PermissionRequest` hook event. For a `Bash` prompt, it writes `<HC_TERMINAL_ID>.pending.json` in the pending folder: the terminal, the agent process ID, the Claude session ID, the time, the command, the description, and the folder. It keeps no other tool input. For another tool, it removes the terminal's record.
- The pending folder is `$XDG_RUNTIME_DIR/postbox-pending`, mode 700. Each file has mode 600.
- Retention: the bridge removes a record after Allow or Deny. Each 60 seconds, the bridge removes each file older than 15 minutes. The record hook does the same at each run. So a file stays at most about 16 minutes while the bridge runs. The folder is in memory and goes away at logout or restart.
- The bridge reads the record from `BRIDGE_PENDING_DIR`. It offers Allow only if all of these are true:
  - The terminal and the process ID match `hc get`.
  - The record time is from 10 seconds before to 2 seconds after the terminal became blocked.
  - The command on the screen is the record command, without spaces, or the start of it, cut off with `…`.
  - Option 1 on the screen is `Yes`.
- The pop-out shows the exact command, the folder, and the agent's description. Each character outside printable ASCII shows as a marked box, for example `tab` or `U+200B`.
- `ref` includes the record, with its process ID and time. A new record changes `ref`, so an Allow for an older prompt gets 409. A blinking `●` at the start of a line does not change `ref`.
- Allow writes a grant: a new file `<HC_TERMINAL_ID>.grant.<random>.json` with the exact command, the folder, the agent process ID, the session ID, and the time. Then the bridge presses Esc and tells the agent to run the same command again.
- The same `record` hook uses the grant when the agent runs the command again. Before it writes a new record, it looks for grant files of the terminal. For each grant file, it first moves the file to a name of its own, then reads it. So two hooks cannot use one grant. It answers the prompt with `{"behavior": "allow"}` only if all of these are the same as in the grant: the command, character for character, the folder, the session ID, and the agent process ID. The grant must be at most 2 minutes old. A used or expired grant is removed. A grant for another call goes back under its name. Any other command gets the normal prompt.
- The grant answers the `PermissionRequest` event. Each command that shows a prompt needs approval in the terminal or in Postbox.
- So an Allow can only allow the exact command that the pop-out showed, one time, in the same folder, for the same agent.
- The hook prints only an allow answer and exits with code 0. It needs `/usr/bin/python3`, version 3.11 or newer.
- A process of the same user can write a false grant. It can also press keys in the terminal with `hc`, so the grant does not give it more access.

Install the hook in your Claude Code settings. Set `<path>` to the absolute path of the `hook` folder:

```json
{"hooks": {
  "PermissionRequest": [{"hooks": [{"type": "command", "command": "<path>/permission-hook.sh record", "timeout": 5}]}]
}}
```

Set `BRIDGE_PENDING_DIR` to the pending folder. Give the bridge write access to this folder.

A Claude session reads its hooks only when it starts. An agent that started before the hooks went in gets no record, so Postbox offers only Deny. Restart the agent to use Allow.

## Tests

Run the tests in the demo image:

```bash
podman run --rm postbox-demo node --test
```

## License

Postbox uses the [MIT License](LICENSE).
