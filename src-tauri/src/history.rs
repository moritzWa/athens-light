use std::{
    fs,
    path::{Path, PathBuf},
};

use std::process::Command;

use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

// One folder per document under the app data folder, named after the document's path.
// It holds index.json and the saved texts, each named by the SHA-256 of its content.
// The frontend decides what to keep; this only stores and fetches.
const INDEX: &str = "index.json";

// Bounded local diagnostics for worker failures in signed builds, where there is no browser console.
#[tauri::command]
pub fn history_diagnostic(app: AppHandle, message: String) -> Result<(), String> {
    use std::io::Write;
    let path = root(&app)?.join("worker-errors.log");
    if fs::metadata(&path).map(|m| m.len() > 8192).unwrap_or(false) {
        let _ = fs::remove_file(&path);
    }
    fs::create_dir_all(path.parent().ok_or("No history folder")?).map_err(|e| e.to_string())?;
    let mut file = fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    let message: String = message.chars().take(1000).collect();
    writeln!(file, "{message}").map_err(|e| e.to_string())
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("history"))
        .map_err(|e| e.to_string())
}

pub(crate) fn folder(root: &Path, document: &str) -> PathBuf {
    let digest = Sha256::digest(document.as_bytes());
    let name: String = digest[..8].iter().map(|byte| format!("{byte:02x}")).collect();
    root.join(name)
}

fn blob_name(hash: &str) -> Result<String, String> {
    if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(format!("{}.md", hash.to_ascii_lowercase()))
    } else {
        Err("Invalid history key".into())
    }
}

// Write to a sibling file and rename so a crash never leaves half a file.
fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let parent = path.parent().ok_or("No folder")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, text).map_err(|e| e.to_string())?;
    fs::rename(&temp, path).map_err(|e| e.to_string())
}

pub(crate) fn read_index_in(root: &Path, document: &str) -> Option<String> {
    fs::read_to_string(folder(root, document).join(INDEX)).ok()
}

fn write_index_in(root: &Path, document: &str, json: &str) -> Result<(), String> {
    write_atomic(&folder(root, document).join(INDEX), json)
}

pub(crate) fn read_blob_in(root: &Path, document: &str, hash: &str) -> Option<String> {
    fs::read_to_string(folder(root, document).join(blob_name(hash).ok()?)).ok()
}

fn write_blob_in(root: &Path, document: &str, hash: &str, text: &str) -> Result<(), String> {
    let path = folder(root, document).join(blob_name(hash)?);
    if path.exists() {
        return Ok(());
    }
    write_atomic(&path, text)
}

fn prune_in(root: &Path, document: &str, keep: &[String]) -> Result<(), String> {
    let keep: Vec<String> = keep.iter().filter_map(|hash| blob_name(hash).ok()).collect();
    let Ok(entries) = fs::read_dir(folder(root, document)) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.ends_with(".md") && !keep.contains(&name) {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

fn move_in(root: &Path, from: &str, to: &str) {
    let (old, new) = (folder(root, from), folder(root, to));
    if old != new && old.exists() && !new.exists() {
        let _ = fs::rename(old, new);
    }
}

// A renamed document keeps its history.
pub fn move_history(app: &AppHandle, from: &str, to: &str) {
    if let Ok(root) = root(app) {
        move_in(&root, from, to);
    }
}

#[tauri::command]
pub fn history_read_index(app: AppHandle, path: String) -> Result<Option<String>, String> {
    Ok(read_index_in(&root(&app)?, &path))
}

#[tauri::command]
pub fn history_write_index(app: AppHandle, path: String, json: String) -> Result<(), String> {
    write_index_in(&root(&app)?, &path, &json)
}

#[tauri::command]
pub fn history_read_blob(app: AppHandle, path: String, hash: String) -> Result<Option<String>, String> {
    Ok(read_blob_in(&root(&app)?, &path, &hash))
}

#[tauri::command]
pub fn history_write_blob(app: AppHandle, path: String, hash: String, text: String) -> Result<(), String> {
    write_blob_in(&root(&app)?, &path, &hash, &text)
}

#[tauri::command]
pub fn history_prune(app: AppHandle, path: String, keep: Vec<String>, ids: Option<Vec<String>>) -> Result<(), String> {
    let root = root(&app)?;
    prune_in(&root, &path, &keep)?;
    if let Some(ids) = ids {
        prune_names_in(&root, &path, &ids);
    }
    Ok(())
}

// Explicit names, given to edits by agents (or anyone else) through `athens-light history name`.
// Each name is a file of its own, so a program naming an edit never has to rewrite index.json,
// which the window rewrites as a whole whenever it records something.
//   names/<edit id>.json            the name of an edit that is in the index
//   names/pending/<before hash>.json  a name given before the app recorded the edit it belongs to
const NAMES: &str = "names";
const PENDING: &str = "pending";
pub const NAME_LIMIT: usize = 100;

/// The id of an edit: when it began and the text it started from. Neither ever changes, however
/// many later writes join the edit, so the id is stable. The same formula is in history.ts.
pub fn entry_id(at: i64, before: &str) -> String {
    let mut digits = Vec::new();
    let mut n = at.max(0) as u64;
    loop {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.reverse();
    let prefix: String = before.chars().take(8).collect();
    format!("{}-{}", String::from_utf8(digits).unwrap_or_default(), prefix)
}

fn names_folder(root: &Path, document: &str) -> PathBuf {
    folder(root, document).join(NAMES)
}

/// One line, collapsed whitespace, at most NAME_LIMIT characters. None when nothing is left.
pub fn clean_name(name: &str) -> Option<String> {
    let line = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        None
    } else {
        Some(line.chars().take(NAME_LIMIT).collect())
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn name_record(id: &str, name: &str, by: &str, at: i64) -> String {
    serde_json::json!({ "id": id, "name": name, "by": by, "at": at }).to_string()
}

/// Names the edit `id`. An empty name takes the explicit name away, so the automatic one shows again.
pub fn write_name_in(root: &Path, document: &str, id: &str, name: &str, by: &str, now: i64) -> Result<(), String> {
    if !valid_id(id) {
        return Err("Invalid edit id".into());
    }
    let path = names_folder(root, document).join(format!("{id}.json"));
    match clean_name(name) {
        Some(name) => write_atomic(&path, &name_record(id, &name, by, now)),
        None => {
            let _ = fs::remove_file(path);
            Ok(())
        }
    }
}

/// A name for the edit that is about to be recorded: the one that starts from the text `before`.
pub fn write_pending_in(root: &Path, document: &str, before: &str, name: &str, by: &str, now: i64) -> Result<(), String> {
    let key = blob_name(before)?;
    let key = key.trim_end_matches(".md");
    let path = names_folder(root, document).join(PENDING).join(format!("{key}.json"));
    let name = clean_name(name).ok_or("A pending name cannot be empty")?;
    write_atomic(&path, &name_record(key, &name, by, now))
}

pub struct EntryRef {
    pub id: String,
    pub before: String,
}

/// Every explicit name by edit id. A pending name whose edit now exists becomes that edit's name.
pub fn names_in(root: &Path, document: &str, entries: &[EntryRef]) -> serde_json::Map<String, serde_json::Value> {
    let dir = names_folder(root, document);
    let mut found = serde_json::Map::new();
    for entry in entries {
        if !valid_id(&entry.id) {
            continue;
        }
        let path = dir.join(format!("{}.json", entry.id));
        if !path.exists() {
            let Ok(key) = blob_name(&entry.before) else { continue };
            let pending = dir.join(PENDING).join(format!("{}.json", key.trim_end_matches(".md")));
            if let Some(record) = fs::read_to_string(&pending).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) {
                let name = record["name"].as_str().unwrap_or("");
                let by = record["by"].as_str().unwrap_or("agent");
                let at = record["at"].as_i64().unwrap_or(0);
                if write_name_in(root, document, &entry.id, name, by, at).is_ok() {
                    let _ = fs::remove_file(&pending);
                }
            }
        }
        if let Some(record) = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) {
            if record["name"].as_str().is_some() {
                found.insert(entry.id.clone(), record);
            }
        }
    }
    found
}

/// Takes away the names of edits that were dropped from the history, and pending names that are a month old.
pub fn prune_names_in(root: &Path, document: &str, ids: &[String]) {
    let dir = names_folder(root, document);
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(id) = name.strip_suffix(".json") {
                if !ids.iter().any(|keep| keep == id) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(dir.join(PENDING)) {
        for entry in entries.flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 30 * 24 * 3600);
            if old {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[derive(Deserialize)]
pub struct EntryArg {
    id: String,
    before: String,
}

#[tauri::command]
pub fn history_names(app: AppHandle, path: String, entries: Vec<EntryArg>) -> Result<serde_json::Value, String> {
    let refs: Vec<EntryRef> = entries.into_iter().map(|e| EntryRef { id: e.id, before: e.before }).collect();
    Ok(serde_json::Value::Object(names_in(&root(&app)?, &path, &refs)))
}

/// One saved text of a document, with the name of the edit that led to it.
#[derive(Deserialize)]
pub struct Version {
    /// When the edit last wrote, in milliseconds since the epoch.
    at: i64,
    message: String,
    text: String,
}

fn free_folder(parent: &Path, name: &str) -> PathBuf {
    let mut folder = parent.join(name);
    let mut n = 2;
    while folder.exists() {
        folder = parent.join(format!("{name} {n}"));
        n += 1;
    }
    folder
}

fn run_git(folder: &Path, date: Option<&str>, args: &[&str]) -> Result<(), String> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(folder)
        .args(["-c", "user.name=Athens Light", "-c", "user.email=athens-light@localhost"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null());
    if let Some(date) = date {
        command.env("GIT_AUTHOR_DATE", date).env("GIT_COMMITTER_DATE", date);
    }
    let output = command.output().map_err(|e| format!("Could not run git: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

// A new git repository in a new folder inside `parent`: one commit per version, oldest first,
// so `git log` lists the edits by name and `git show` shows what each one changed.
fn export_in(parent: &Path, name: &str, file_name: &str, versions: &[Version]) -> Result<PathBuf, String> {
    let folder = free_folder(parent, name);
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    run_git(&folder, None, &["init", "-q"])?;
    let mut last: Option<&str> = None;
    for version in versions {
        if last == Some(version.text.as_str()) {
            continue;
        }
        fs::write(folder.join(file_name), &version.text).map_err(|e| e.to_string())?;
        run_git(&folder, None, &["add", "--", file_name])?;
        let date = format!("@{} +0000", version.at.div_euclid(1000));
        run_git(&folder, Some(&date), &["commit", "-q", "--allow-empty-message", "-m", &version.message])?;
        last = Some(&version.text);
    }
    Ok(folder)
}

/// Asks where to put it, then writes the edit history as a git repository. None when the dialog was cancelled.
#[tauri::command]
pub async fn history_export(
    app: AppHandle,
    window: WebviewWindow,
    name: String,
    file_name: String,
    versions: Vec<Version>,
) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Export edit history to")
        .blocking_pick_folder();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let parent = picked.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        export_in(&parent, &name, &file_name, &versions).map(|folder| Some(folder.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "athens-history-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[test]
    fn stores_an_index_and_texts_per_document() {
        let root = temp();
        assert_eq!(read_index_in(&root, "/a.md"), None);
        write_index_in(&root, "/a.md", "{\"x\":1}").unwrap();
        write_blob_in(&root, "/a.md", A, "first").unwrap();
        assert_eq!(read_index_in(&root, "/a.md").as_deref(), Some("{\"x\":1}"));
        assert_eq!(read_blob_in(&root, "/a.md", A).as_deref(), Some("first"));
        assert_eq!(read_blob_in(&root, "/a.md", B), None);
        assert_eq!(read_index_in(&root, "/b.md"), None);
        assert_eq!(read_blob_in(&root, "/b.md", A), None);
        // A text is never rewritten once stored.
        write_blob_in(&root, "/a.md", A, "changed").unwrap();
        assert_eq!(read_blob_in(&root, "/a.md", A).as_deref(), Some("first"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn keys_that_are_not_hashes_are_refused() {
        let root = temp();
        for bad in ["../index", "abc", &"g".repeat(64), "", &format!("{A}/")] {
            assert!(write_blob_in(&root, "/a.md", bad, "x").is_err(), "{bad}");
            assert_eq!(read_blob_in(&root, "/a.md", bad), None);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pruning_keeps_only_listed_texts_and_the_index() {
        let root = temp();
        write_index_in(&root, "/a.md", "{}").unwrap();
        write_blob_in(&root, "/a.md", A, "a").unwrap();
        write_blob_in(&root, "/a.md", B, "b").unwrap();
        prune_in(&root, "/a.md", &[B.to_string()]).unwrap();
        assert_eq!(read_blob_in(&root, "/a.md", A), None);
        assert_eq!(read_blob_in(&root, "/a.md", B).as_deref(), Some("b"));
        assert!(read_index_in(&root, "/a.md").is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn exports_one_commit_per_changed_version() {
        let parent = temp();
        let version = |at: i64, message: &str, text: &str| Version { at, message: message.into(), text: text.into() };
        let versions = [
            version(1_000_000, "Earlier version", "one"),
            version(2_000_000, "Added acquisition stories", "one\ntwo"),
            version(3_000_000, "Same text again", "one\ntwo"),
            version(4_000_000, "Cut the intro", "two"),
        ];
        let folder = export_in(&parent, "essay history", "essay.md", &versions).unwrap();
        let log = Command::new("git").arg("-C").arg(&folder).args(["log", "--format=%s|%at"]).output().unwrap();
        assert_eq!(
            String::from_utf8_lossy(&log.stdout),
            "Cut the intro|4000\nAdded acquisition stories|2000\nEarlier version|1000\n"
        );
        assert_eq!(fs::read_to_string(folder.join("essay.md")).unwrap(), "two");
        // A second export does not touch the first.
        assert_ne!(export_in(&parent, "essay history", "essay.md", &versions).unwrap(), folder);
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn a_renamed_document_keeps_its_history() {
        let root = temp();
        write_index_in(&root, "/old.md", "{\"x\":1}").unwrap();
        write_blob_in(&root, "/old.md", A, "text").unwrap();
        move_in(&root, "/old.md", "/new.md");
        assert_eq!(read_index_in(&root, "/old.md"), None);
        assert_eq!(read_index_in(&root, "/new.md").as_deref(), Some("{\"x\":1}"));
        assert_eq!(read_blob_in(&root, "/new.md", A).as_deref(), Some("text"));
        fs::remove_dir_all(root).unwrap();
    }
}
