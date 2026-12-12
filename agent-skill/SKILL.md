---
name: athens-light
description: Use before creating, rewriting or editing any Markdown or text file, and after you finish editing one. The human may have it open in Athens Light and be editing it right now; this tells you how to change it without erasing their edits, and how to name your edit in the file's edit history.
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

## Name your edit

Athens Light keeps an edit history per file (its Changes button). When you finish a change to a file the human may have open, name that edit in one short past-tense phrase, so they can find it later ("Added acquisition stories", "Cut the pricing section"). Do this once per piece of work, after your last write:

```sh
~/.claude/skills/athens-light/athens-history name <file> latest "Added acquisition stories"
```

(For OpenCode the script is in `~/.config/opencode/skills/athens-light/`.) `latest` is the edit you just made: the command waits a few seconds until Athens Light has recorded it. Writes less than 2 minutes apart are one edit, so name it once; naming it again renames it. If you forget, Athens Light names the edit itself, but a name you give always wins over that. Do not put the file's name, the date or your own name in the name.

Other commands:

- `athens-history list <file>` shows the edits, newest first: id, when, lines added and removed, and the name (yours, or the automatic one) with who gave it. Add `--json` for scripts.
- `athens-history show <file> <id|latest>` shows one edit with a diff of what it changed.
- `athens-history name <file> <id> "<name>"` names or renames an older edit by its id from `list`. `name <file> <id> --clear` takes your name away so the automatic one shows again.

This does not change the file and is not a way to edit it. If it says there is no history for the file, the file has never been opened in Athens Light (or was moved or renamed outside it); skip naming and carry on. A file under 15 minutes old records no edits, so there is nothing to name yet.

Optional: `stale-write-guard.py`, next to this file, is a Claude Code hook that blocks a whole-file `Write` over a file that changed since you last read it. To enable it, add it as a `PreToolUse` and `PostToolUse` hook for `Read|Write|Edit|MultiEdit` in `~/.claude/settings.json`:

```json
{ "type": "command", "command": "python3 ~/.claude/skills/athens-light/stale-write-guard.py" }
```
