#!/usr/bin/env python3
"""PreToolUse/PostToolUse guard: never overwrite a file that changed since you last saw it.

Why this exists: an agent that regenerates a file from its own stale copy erases the edits a
person made in Athens Light in the meantime. This guard stops that for the Write tool.

How it works (per session, state in ~/.cache/stale-write-guard/):
  PostToolUse Read/Write/Edit/MultiEdit: remember the file's sha256 (what you last saw or wrote).
  PreToolUse Write (whole-file overwrite of an existing file): block when the file on disk no
  longer matches what you last saw, or when you never read it and it is open in Athens Light.
  Edit/MultiEdit are exact-string replacements, so they are allowed.

When blocked: read the file again, diff it against what you meant to write, carry the
human's changes over, and make your change with targeted Edit calls instead of a Write.
This hook cannot see writes made from inside a script (Bun.write, shell redirects, python
open(...,'w')). Those need the same discipline: read first, diff, edit in place.
Exit 2 blocks the call.
"""
import hashlib, json, os, sys

STATE_DIR = os.path.expanduser("~/.cache/stale-write-guard")
ATHENS = os.path.expanduser("~/Library/Application Support/com.moritz.athenslight/session.json")


def sha(path):
    try:
        with open(path, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    except OSError:
        return None


def state_file(session):
    os.makedirs(STATE_DIR, exist_ok=True)
    safe = "".join(c for c in (session or "nosession") if c.isalnum() or c in "-_")
    return os.path.join(STATE_DIR, safe + ".json")


def load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return {}


def athens_open():
    try:
        with open(ATHENS) as f:
            return set(json.load(f).get("open", []))
    except Exception:
        return set()


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return 0
    tool = (data.get("tool_name") or "").lower().split("__")[-1]
    event = data.get("hook_event_name") or ""
    ti = data.get("tool_input") or {}
    path = ti.get("file_path") or ti.get("filePath") or ti.get("path")
    if not path or tool not in {"read", "write", "edit", "multiedit"}:
        return 0
    if not os.path.isabs(path):
        path = os.path.join(data.get("cwd") or os.getcwd(), path)
    path = os.path.realpath(path)
    sf = state_file(data.get("session_id"))
    seen = load(sf)

    if event == "PostToolUse":
        h = sha(path)
        if h:
            seen[path] = h
            with open(sf, "w") as f:
                json.dump(seen, f)
        return 0

    if tool != "write" or not os.path.exists(path):
        return 0
    current = sha(path)
    last = seen.get(path)
    if last and current != last:
        reason = "changed on disk since you last read or wrote it (someone else edited it)"
    elif not last and path in {os.path.realpath(p) for p in athens_open()}:
        reason = "open in Athens Light and you have not read it in this session"
    else:
        return 0
    sys.stderr.write(
        f"BLOCKED: {path} {reason}. Writing the whole file would erase their edits. "
        "Read it again, diff it against what you intended to write, keep their changes, "
        "and make your change with targeted Edit calls instead of Write.\n"
    )
    return 2


if __name__ == "__main__":
    sys.exit(main())
