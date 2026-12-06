---
name: athens-light
description: Use before creating, rewriting or editing any Markdown or text file. The human may have it open in Athens Light and be editing it right now; this tells you how to change it without erasing their edits.
---

# Files open in Athens Light

The human edits documents in Athens Light, which saves automatically. A file you are about to change may hold edits you have not seen.

The documents open right now are listed under `"open"` in
`~/Library/Application Support/com.moritz.athenslight/session.json`.

Rules:

1. Read the current file before you touch it. If it changed since you last read or wrote it, read it again first.
2. Change it with targeted edits (exact-string replacement, a patch). Never regenerate the whole file from your own copy, and never overwrite it with a redirect, `Write`, `Bun.write` or `open(path, "w")`.
3. Diff the current file against what you last wrote. A line you did not write is the human's edit: keep it.
4. If you must produce a new full version, merge the human's changes into it first, then apply it as edits.
5. After your change, read the file back and check that their edits are still there.

Athens Light merges outside writes with what is in its window and keeps the previous versions in its history (the Changes button), but that is a safety net. Do not rely on it.

Optional: `stale-write-guard.py`, next to this file, is a Claude Code hook that blocks a whole-file `Write` over a file that changed since you last read it. To enable it, add it as a `PreToolUse` and `PostToolUse` hook for `Read|Write|Edit|MultiEdit` in `~/.claude/settings.json`:

```json
{ "type": "command", "command": "python3 ~/.claude/skills/athens-light/stale-write-guard.py" }
```
