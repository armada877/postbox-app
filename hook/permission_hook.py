import json
import os
import sys
import time

MAX_INPUT = 262_144
MAX_AGE_S = 900
GRANT_S = 120
ALLOW_ONCE = json.dumps({"hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {"behavior": "allow"},
}})


def now_ms():
    return int(time.time() * 1000)


def remove(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def write_private(path, data):
    temp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(data)
    os.replace(temp, path)


def prune(folder):
    limit = time.time() - MAX_AGE_S
    for name in os.listdir(folder):
        path = os.path.join(folder, name)
        try:
            if os.lstat(path).st_mtime < limit:
                os.unlink(path)
        except OSError:
            pass


def record(folder, terminal, event):
    path = os.path.join(folder, f"{terminal}.pending.json")
    prune(folder)
    remove(path)
    if event.get("hook_event_name") != "PermissionRequest" or event.get("tool_name") != "Bash":
        return
    if grant(folder, terminal, event):
        print(ALLOW_ONCE)
        return
    tool_input = event.get("tool_input") or {}
    command = tool_input.get("command")
    if not isinstance(command, str) or not command:
        return
    entry = {
        "terminal": terminal,
        "pid": os.getppid(),
        "time": now_ms(),
        "command": command,
        "description": str(tool_input.get("description") or ""),
        "cwd": str(event.get("cwd") or ""),
        "session": str(event.get("session_id") or ""),
    }
    write_private(path, json.dumps(entry))


def allowed(entry, terminal, event):
    fresh = now_ms() - int(entry.get("time", 0)) <= GRANT_S * 1000
    return (
        fresh
        and entry.get("terminal") == terminal
        and entry.get("command") == (event.get("tool_input") or {}).get("command")
        and entry.get("cwd") == event.get("cwd")
        and entry.get("session") == event.get("session_id")
        and entry.get("pid") == os.getppid()
    )


def expired(entry):
    return now_ms() - int(entry.get("time", 0)) > GRANT_S * 1000


def claim(folder, name):
    claimed = os.path.join(folder, f".claimed.{os.getpid()}.{name}")
    try:
        os.rename(os.path.join(folder, name), claimed)
    except OSError:
        return None, None
    try:
        with open(claimed, encoding="utf-8") as handle:
            return claimed, json.load(handle)
    except (OSError, ValueError):
        return claimed, None


def grant(folder, terminal, event):
    prefix = f"{terminal}.grant."
    for name in sorted(os.listdir(folder)):
        if not (name.startswith(prefix) and name.endswith(".json")):
            continue
        claimed, entry = claim(folder, name)
        if claimed is None:
            continue
        if entry is not None and allowed(entry, terminal, event):
            remove(claimed)
            return True
        if entry is None or expired(entry):
            remove(claimed)
        else:
            os.rename(claimed, os.path.join(folder, name))
    return False


def main():
    mode, terminal = sys.argv[1], sys.argv[2]
    folder = os.environ["POSTBOX_PENDING_DIR"]
    event = json.loads(sys.stdin.read(MAX_INPUT + 1)[:MAX_INPUT] or "{}")
    if mode == "record":
        record(folder, terminal, event)


try:
    main()
except Exception:
    pass
sys.exit(0)
