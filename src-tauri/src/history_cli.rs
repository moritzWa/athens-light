// `athens-light history ...`: lets an agent or a script read a document's edit history and name its
// edits, without a window. It reads the same store the app writes (see history.rs) and writes only
// names, as separate files, so it can run while the app is open.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::history::{entry_id, names_in, read_blob_in, read_index_in, write_name_in, write_pending_in, EntryRef, NAME_LIMIT};

// `latest` only means the edit that was just made: an older one has to be named by its id.
const LATEST_MAX_AGE_MS: i64 = 15 * 60_000;
const DEFAULT_WAIT_SECS: u64 = 8;
const DEFAULT_DIFF_LINES: usize = 400;

const USAGE: &str = "Usage:
  athens-light history list <file> [--json]
      Edits recorded for the file, newest first: id, when, lines added and removed, name.
  athens-light history show <file> <id|latest> [--json] [--max-lines N]
      One edit with a unified diff of what it changed.
  athens-light history name <file> <id|latest> <name> [--by <who>] [--wait <seconds>]
      Names an edit (past tense, a few words: \"Added acquisition stories\"). An explicit name
      always wins over the automatic one. Naming again renames. `latest` is the edit that was
      just made; the command waits until Athens Light has recorded it.
  athens-light history name <file> <id> --clear
      Takes the explicit name away, so the automatic name shows again.
Exit status: 0 done, 1 failed, 2 wrong usage.";

pub struct Edit {
    pub id: String,
    pub at: i64,
    pub last: i64,
    pub before: String,
    pub after: Option<String>,
    // A name the model made, kept while the edit has not written again since.
    pub model_title: Option<String>,
}

struct Doc {
    root: PathBuf,
    // The path the history is stored under.
    document: String,
    known: Option<String>,
    // Newest first, as in the index.
    edits: Vec<Edit>,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn data_root() -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os("ATHENS_LIGHT_DATA_DIR") {
        return Ok(PathBuf::from(dir).join("history"));
    }
    let home = std::env::var_os("HOME").ok_or("No home folder")?;
    Ok(PathBuf::from(home).join("Library/Application Support/com.moritz.athenslight/history"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn text_hash(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

fn parse_edits(index: &Value) -> Vec<Edit> {
    index["entries"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|e| {
                    let (at, last, before) = (e["at"].as_i64()?, e["last"].as_i64()?, e["before"].as_str()?);
                    let model_title = match (e["title"].as_str(), e["titleLast"].as_i64()) {
                        (Some(title), Some(made)) if made == last => Some(title.to_string()),
                        _ => None,
                    };
                    Some(Edit { id: entry_id(at, before), at, last, before: before.to_string(), after: e["after"].as_str().map(str::to_string), model_title })
                })
                .collect()
        })
        .unwrap_or_default()
}

impl Doc {
    fn load_at(root: &Path, document: &str) -> Option<Doc> {
        let index: Value = serde_json::from_str(&read_index_in(root, document)?).ok()?;
        Some(Doc {
            root: root.to_path_buf(),
            document: document.to_string(),
            known: index["known"].as_str().map(str::to_string),
            edits: parse_edits(&index),
        })
    }

    // The app stores history under the path as it opened it, which is the absolute path without
    // following links, so that is tried first.
    fn open(root: &Path, file: &str) -> Result<Doc, String> {
        let absolute = std::path::absolute(file).map_err(|e| e.to_string())?;
        let mut tried = vec![absolute.to_string_lossy().to_string()];
        if let Ok(real) = fs::canonicalize(file) {
            let real = real.to_string_lossy().to_string();
            if !tried.contains(&real) {
                tried.push(real);
            }
        }
        for document in &tried {
            if let Some(doc) = Doc::load_at(root, document) {
                return Ok(doc);
            }
        }
        Err(format!(
            "No edit history for {}. Athens Light keeps history per file path, for files it has opened: open the file in Athens Light once (a moved or renamed file starts a history of its own).",
            tried[0]
        ))
    }

    fn reload(&mut self) {
        if let Some(fresh) = Doc::load_at(&self.root, &self.document) {
            *self = fresh;
        }
    }

    // The text an edit led to: what the next newer edit started from, or the text the app last saw.
    fn after_of(&self, index: usize) -> Option<String> {
        let hash = self.edits[index].after.clone().or_else(|| if index == 0 { self.known.clone() } else { Some(self.edits[index - 1].before.clone()) })?;
        read_blob_in(&self.root, &self.document, &hash)
    }

    fn before_of(&self, index: usize) -> Option<String> {
        read_blob_in(&self.root, &self.document, &self.edits[index].before)
    }

    fn explicit_names(&self) -> HashMap<String, Value> {
        let refs: Vec<EntryRef> = self.edits.iter().map(|e| EntryRef { id: e.id.clone(), before: e.before.clone() }).collect();
        names_in(&self.root, &self.document, &refs).into_iter().collect()
    }
}

/// How many lines an edit added and removed, ignoring order and blank lines. The history keeps whole
/// texts, not diffs, so this is worked out from the two texts.
pub fn line_stats(before: &str, after: &str) -> (usize, usize) {
    let mut spare: HashMap<&str, usize> = HashMap::new();
    for line in before.lines().map(str::trim).filter(|l| !l.is_empty()) {
        *spare.entry(line).or_default() += 1;
    }
    let mut added = 0;
    for line in after.lines().map(str::trim).filter(|l| !l.is_empty()) {
        match spare.get_mut(line) {
            Some(n) if *n > 0 => *n -= 1,
            _ => added += 1,
        }
    }
    (added, spare.values().sum())
}

pub fn iso(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days since 1970-01-01 to a calendar date.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

fn ago(now: i64, ms: i64) -> String {
    let secs = ((now - ms) / 1000).max(0);
    match secs {
        0..=59 => "just now".into(),
        60..=3599 => format!("{}m ago", secs / 60),
        3600..=86_399 => format!("{}h ago", secs / 3600),
        _ => format!("{}d ago", secs / 86_400),
    }
}

struct Shown {
    name: Option<String>,
    // "explicit" for a name someone gave, "automatic" for the model's.
    source: &'static str,
    by: Option<String>,
}

fn shown(edit: &Edit, explicit: &HashMap<String, Value>) -> Shown {
    if let Some(record) = explicit.get(&edit.id) {
        return Shown {
            name: record["name"].as_str().map(str::to_string),
            source: "explicit",
            by: record["by"].as_str().map(str::to_string),
        };
    }
    match &edit.model_title {
        Some(title) => Shown { name: Some(title.clone()), source: "automatic", by: None },
        None => Shown { name: None, source: "none", by: None },
    }
}

fn describe(doc: &Doc, index: usize, explicit: &HashMap<String, Value>, now: i64) -> Value {
    let edit = &doc.edits[index];
    let name = shown(edit, explicit);
    let stats = match (doc.before_of(index), doc.after_of(index)) {
        (Some(before), Some(after)) => Some(line_stats(&before, &after)),
        _ => None,
    };
    json!({
        "id": edit.id,
        "started": iso(edit.at),
        "last_write": iso(edit.last),
        "age": ago(now, edit.last),
        "name": name.name,
        "name_source": name.source,
        "named_by": name.by,
        "lines_added": stats.map(|s| s.0),
        "lines_removed": stats.map(|s| s.1),
    })
}

fn flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn value_of(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

// Arguments that are not flags or the value of a flag.
fn positionals(args: &[String]) -> Vec<String> {
    let takes_value = ["--by", "--wait", "--max-lines"];
    let mut out = Vec::new();
    let mut skip = false;
    for arg in args {
        if skip {
            skip = false;
        } else if takes_value.contains(&arg.as_str()) {
            skip = true;
        } else if !arg.starts_with("--") {
            out.push(arg.clone());
        }
    }
    out
}

fn find_edit(doc: &Doc, selector: &str) -> Result<usize, String> {
    if selector == "latest" {
        return if doc.edits.is_empty() {
            Err("No edits are recorded for this file yet. Athens Light records none for a file under 15 minutes old.".into())
        } else {
            Ok(0)
        };
    }
    let exact: Vec<usize> = (0..doc.edits.len()).filter(|&i| doc.edits[i].id == selector).collect();
    if let [only] = exact[..] {
        return Ok(only);
    }
    let starting: Vec<usize> = (0..doc.edits.len()).filter(|&i| selector.len() >= 4 && doc.edits[i].id.starts_with(selector)).collect();
    match starting[..] {
        [only] => Ok(only),
        [] => Err(format!("No edit has the id {selector}. `athens-light history list <file>` shows the ids.")),
        _ => Err(format!("More than one edit starts with {selector}; give the whole id.")),
    }
}

fn list(root: &Path, args: &[String]) -> Result<i32, String> {
    let words = positionals(args);
    let [file] = &words[..] else { return Err("list needs one file".into()) };
    let doc = Doc::open(root, file)?;
    let explicit = doc.explicit_names();
    let now = now_ms();
    let rows: Vec<Value> = (0..doc.edits.len()).map(|i| describe(&doc, i, &explicit, now)).collect();
    if flag(args, "--json") {
        println!("{}", serde_json::to_string_pretty(&json!({ "file": doc.document, "edits": rows })).unwrap());
        return Ok(0);
    }
    if rows.is_empty() {
        println!("{}: no edits recorded", doc.document);
        return Ok(0);
    }
    println!("{}: {} edits, newest first", doc.document, rows.len());
    for row in rows {
        let lines = match (row["lines_added"].as_u64(), row["lines_removed"].as_u64()) {
            (Some(a), Some(r)) => format!("+{a} -{r} lines"),
            _ => "lines unknown".into(),
        };
        let name = match row["name"].as_str() {
            Some(name) if row["name_source"] == "explicit" => format!("\"{name}\" (named by {})", row["named_by"].as_str().unwrap_or("someone")),
            Some(name) => format!("\"{name}\" (automatic)"),
            None => "(no name yet)".into(),
        };
        println!("{}  {} ({})  {}  {}", row["id"].as_str().unwrap(), row["started"].as_str().unwrap(), row["age"].as_str().unwrap(), lines, name);
    }
    Ok(0)
}

fn unified_diff(before: &str, after: &str) -> String {
    let dir = std::env::temp_dir();
    let stamp = format!("athens-history-{}-{}", std::process::id(), now_ms());
    let (a, b) = (dir.join(format!("{stamp}-before.md")), dir.join(format!("{stamp}-after.md")));
    let _ = fs::write(&a, before);
    let _ = fs::write(&b, after);
    let output = Command::new("diff").args(["-u", "--label", "before", "--label", "after"]).arg(&a).arg(&b).output();
    let _ = fs::remove_file(&a);
    let _ = fs::remove_file(&b);
    match output {
        Ok(output) => String::from_utf8_lossy(&output.stdout).to_string(),
        Err(_) => "(diff is not available on this computer)".into(),
    }
}

fn show(root: &Path, args: &[String]) -> Result<i32, String> {
    let words = positionals(args);
    let [file, selector] = &words[..] else { return Err("show needs a file and an edit id (or latest)".into()) };
    let doc = Doc::open(root, file)?;
    let index = find_edit(&doc, selector)?;
    let explicit = doc.explicit_names();
    let mut row = describe(&doc, index, &explicit, now_ms());
    let (before, after) = (doc.before_of(index), doc.after_of(index));
    let max: usize = value_of(args, "--max-lines").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_DIFF_LINES);
    let diff = match (&before, &after) {
        (Some(before), Some(after)) => unified_diff(before, after),
        _ => String::new(),
    };
    let total = diff.lines().count();
    let cut: String = diff.lines().take(max).collect::<Vec<_>>().join("\n");
    row["diff"] = Value::String(cut.clone());
    row["diff_truncated"] = Value::Bool(total > max);
    if flag(args, "--json") {
        println!("{}", serde_json::to_string_pretty(&row).unwrap());
        return Ok(0);
    }
    println!("edit {}", row["id"].as_str().unwrap());
    println!("  started    {}", row["started"].as_str().unwrap());
    println!("  last write {} ({})", row["last_write"].as_str().unwrap(), row["age"].as_str().unwrap());
    match row["name"].as_str() {
        Some(name) => println!("  name       \"{name}\" ({})", if row["name_source"] == "explicit" { "explicit" } else { "automatic" }),
        None => println!("  name       (none yet)"),
    }
    if before.is_none() || after.is_none() {
        println!("  The saved text for this edit is gone, so there is no diff.");
    } else {
        println!();
        println!("{cut}");
        if total > max {
            println!("... {} more lines; --max-lines N shows more", total - max);
        }
    }
    Ok(0)
}

fn file_hash(file: &str) -> Result<String, String> {
    let bytes = fs::read(file).map_err(|e| format!("Could not read {file}: {e}"))?;
    Ok(text_hash(&String::from_utf8_lossy(&bytes)))
}

enum Target {
    Edit(usize),
    // The edit has not been recorded yet; it will start from this saved text.
    Coming(String),
}

// `latest` is the edit the file's current text came from. Athens Light records an outside write about
// a second after it happens, so wait for the recorded text to be the file's text.
fn resolve_latest(doc: &mut Doc, file: &str, wait: u64) -> Result<Target, String> {
    let disk = file_hash(file)?;
    let mut waited = 0u64;
    while doc.known.as_deref() != Some(disk.as_str()) && waited < wait * 1000 {
        thread::sleep(Duration::from_millis(250));
        waited += 250;
        doc.reload();
    }
    if doc.known.as_deref() == Some(disk.as_str()) {
        let index = find_edit(doc, "latest")?;
        if now_ms() - doc.edits[index].last > LATEST_MAX_AGE_MS {
            return Err(format!(
                "The newest recorded edit ({}) is more than 15 minutes old, so it is probably not yours. Name an older edit by its id (`history list`).",
                doc.edits[index].id
            ));
        }
        return Ok(Target::Edit(index));
    }
    match &doc.known {
        Some(known) => Ok(Target::Coming(known.clone())),
        None => Err("Athens Light has not seen this file's text yet.".into()),
    }
}

fn name(root: &Path, args: &[String]) -> Result<i32, String> {
    let words = positionals(args);
    if words.len() < 2 {
        return Err("name needs a file and an edit id (or latest)".into());
    }
    let (file, selector) = (words[0].clone(), words[1].clone());
    let clear = flag(args, "--clear");
    let label = words[2..].join(" ");
    if !clear && label.trim().is_empty() {
        return Err("name needs the name, or --clear".into());
    }
    if label.chars().count() > NAME_LIMIT {
        return Err(format!("A name is at most {NAME_LIMIT} characters: a few words, like \"Added acquisition stories\"."));
    }
    let by = value_of(args, "--by").or_else(|| std::env::var("ATHENS_AGENT").ok()).filter(|b| !b.trim().is_empty()).unwrap_or_else(|| "agent".into());
    let wait: u64 = value_of(args, "--wait").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_WAIT_SECS);
    let mut doc = Doc::open(root, &file)?;
    let target = if selector == "latest" { resolve_latest(&mut doc, &file, wait)? } else { Target::Edit(find_edit(&doc, &selector)?) };
    let given = if clear { "" } else { label.as_str() };
    match target {
        Target::Edit(index) => {
            let edit = &doc.edits[index];
            write_name_in(root, &doc.document, &edit.id, given, &by, now_ms())?;
            if clear {
                println!("Cleared the name of edit {}", edit.id);
            } else {
                println!("Named edit {}: \"{}\"", edit.id, label.split_whitespace().collect::<Vec<_>>().join(" "));
            }
        }
        Target::Coming(before) => {
            if clear {
                return Err("The newest edit is not recorded yet, so it has no name to clear.".into());
            }
            write_pending_in(root, &doc.document, &before, given, &by, now_ms())?;
            println!("Athens Light has not recorded this edit yet (is it running?). The name is saved and will go to the edit when it is recorded.");
        }
    }
    Ok(0)
}

pub fn run_in(root: &Path, args: &[String]) -> Result<i32, String> {
    let Some((verb, rest)) = args.split_first() else {
        println!("{USAGE}");
        return Ok(2);
    };
    match verb.as_str() {
        "list" => list(root, rest),
        "show" => show(root, rest),
        "name" => name(root, rest),
        "help" | "--help" | "-h" => {
            println!("{USAGE}");
            Ok(0)
        }
        other => Err(format!("Unknown command {other}.\n{USAGE}")),
    }
}

pub fn run(args: &[String]) -> i32 {
    let result = data_root().and_then(|root| run_in(&root, args));
    match result {
        Ok(code) => code,
        Err(message) => {
            eprintln!("athens-light history: {message}");
            if message.starts_with("Unknown") || message.contains(" needs ") {
                2
            } else {
                1
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("athens-cli-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    // A document with two edits whose history is stored the way the app stores it.
    struct Fixture {
        root: PathBuf,
        file: String,
        ids: [String; 2],
    }

    fn fixture(newest_age_ms: i64, file_text: &str) -> Fixture {
        let dir = temp();
        let root = dir.join("history");
        let file = dir.join("essay.md").to_string_lossy().to_string();
        fs::write(&file, file_text).unwrap();
        let (one, two, three) = ("one\n", "one\ntwo\n", "one\ntwo\nthree\n");
        let (h1, h2, h3) = (text_hash(one), text_hash(two), text_hash(three));
        let now = now_ms();
        let old = now - newest_age_ms - 3_600_000;
        let recent = now - newest_age_ms;
        let index = json!({
            "version": 1,
            "known": h3,
            "entries": [
                { "at": recent, "last": recent, "before": h2 },
                { "at": old, "last": old, "before": h1, "title": "Wrote the second line", "titleLast": old },
            ],
        });
        let folder = crate::history::folder(&root, &file);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("index.json"), index.to_string()).unwrap();
        for (hash, text) in [(&h1, one), (&h2, two), (&h3, three)] {
            fs::write(folder.join(format!("{hash}.md")), text).unwrap();
        }
        Fixture { root, file, ids: [entry_id(recent, &h2), entry_id(old, &h1)] }
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn names(fixture: &Fixture) -> HashMap<String, Value> {
        Doc::open(&fixture.root, &fixture.file).unwrap().explicit_names()
    }

    #[test]
    fn edit_ids_do_not_change() {
        assert_eq!(entry_id(1_000_000, "abcdef0123456789"), "lfls-abcdef01");
        assert_eq!(entry_id(0, "ab"), "0-ab");
    }

    #[test]
    fn an_edit_is_named_by_its_id_and_renamed() {
        let f = fixture(60_000, "one\ntwo\nthree\n");
        let name = |text: &str| run_in(&f.root, &args(&["name", &f.file, &f.ids[1], text, "--by", "opencode"])).unwrap();
        assert_eq!(name("Wrote the intro"), 0);
        let record = &names(&f)[&f.ids[1]];
        assert_eq!((record["name"].as_str(), record["by"].as_str()), (Some("Wrote the intro"), Some("opencode")));
        assert_eq!(name("  Reworked   the\nintro "), 0);
        assert_eq!(names(&f)[&f.ids[1]]["name"], "Reworked the intro");
        // The automatic name is still in the index, and the explicit one is what shows.
        let doc = Doc::open(&f.root, &f.file).unwrap();
        assert_eq!(doc.edits[1].model_title.as_deref(), Some("Wrote the second line"));
        assert_eq!(shown(&doc.edits[1], &names(&f)).name.as_deref(), Some("Reworked the intro"));
        assert_eq!(shown(&doc.edits[1], &HashMap::new()).source, "automatic");
        // Clearing brings the automatic name back.
        assert_eq!(run_in(&f.root, &args(&["name", &f.file, &f.ids[1], "--clear"])).unwrap(), 0);
        assert!(names(&f).is_empty());
    }

    #[test]
    fn latest_names_the_newest_edit_once_the_file_matches_what_the_app_recorded() {
        let f = fixture(60_000, "one\ntwo\nthree\n");
        assert_eq!(run_in(&f.root, &args(&["name", &f.file, "latest", "Added three", "--wait", "0"])).unwrap(), 0);
        assert_eq!(names(&f)[&f.ids[0]]["name"], "Added three");
    }

    #[test]
    fn latest_refuses_an_old_edit() {
        let f = fixture(2 * 3_600_000, "one\ntwo\nthree\n");
        let error = run_in(&f.root, &args(&["name", &f.file, "latest", "Added three", "--wait", "0"])).unwrap_err();
        assert!(error.contains("more than 15 minutes old"), "{error}");
        assert!(names(&f).is_empty());
    }

    #[test]
    fn a_name_for_an_edit_the_app_has_not_recorded_waits_for_it() {
        // The file already holds a fourth line that the app has not recorded.
        let f = fixture(60_000, "one\ntwo\nthree\nfour\n");
        assert_eq!(run_in(&f.root, &args(&["name", &f.file, "latest", "Added four", "--wait", "0"])).unwrap(), 0);
        assert!(names(&f).is_empty(), "the name went to an existing edit");
        // The app records the edit: it starts from the text it knew, and the name goes to it.
        let doc = Doc::open(&f.root, &f.file).unwrap();
        let known = doc.known.clone().unwrap();
        let (four, three) = (text_hash("one\ntwo\nthree\nfour\n"), known.clone());
        let at = now_ms();
        let index = json!({ "version": 1, "known": four, "entries": [
            { "at": at, "last": at, "before": three },
            { "at": doc.edits[0].at, "last": doc.edits[0].last, "before": doc.edits[0].before },
            { "at": doc.edits[1].at, "last": doc.edits[1].last, "before": doc.edits[1].before },
        ] });
        fs::write(crate::history::folder(&f.root, &f.file).join("index.json"), index.to_string()).unwrap();
        let found = names(&f);
        assert_eq!(found[&entry_id(at, &known)]["name"], "Added four");
        assert!(!crate::history::folder(&f.root, &f.file).join("names/pending").join(format!("{known}.json")).exists());
    }

    #[test]
    fn ids_can_be_shortened_but_not_guessed_wrong() {
        let f = fixture(60_000, "one\ntwo\nthree\n");
        let prefix = &f.ids[0][..6];
        assert_eq!(run_in(&f.root, &args(&["name", &f.file, prefix, "Short id"])).unwrap(), 0);
        assert_eq!(names(&f)[&f.ids[0]]["name"], "Short id");
        assert!(run_in(&f.root, &args(&["name", &f.file, "zzzz-nothing", "x"])).is_err());
        assert!(run_in(&f.root, &args(&["name", &f.file, &f.ids[0], &"x".repeat(NAME_LIMIT + 1)])).is_err());
    }

    #[test]
    fn dropped_edits_lose_their_names_and_the_rest_keep_them() {
        let f = fixture(60_000, "one\ntwo\nthree\n");
        run_in(&f.root, &args(&["name", &f.file, &f.ids[0], "Keep me"])).unwrap();
        run_in(&f.root, &args(&["name", &f.file, &f.ids[1], "Drop me"])).unwrap();
        crate::history::prune_names_in(&f.root, &f.file, &[f.ids[0].clone()]);
        let found = names(&f);
        assert_eq!(found.len(), 1);
        assert_eq!(found[&f.ids[0]]["name"], "Keep me");
    }

    #[test]
    fn a_file_without_history_says_how_to_get_one() {
        let f = fixture(60_000, "x");
        let other = f.file.replace("essay", "other");
        let error = run_in(&f.root, &args(&["list", &other])).unwrap_err();
        assert!(error.contains("open the file in Athens Light once"), "{error}");
    }

    #[test]
    fn counts_lines_added_and_removed() {
        assert_eq!(line_stats("a\nb\nc\n", "a\nc\nd\ne\n"), (2, 1));
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(1_781_217_534_000), "2026-06-11T22:38:54Z");
    }
}
