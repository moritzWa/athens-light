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

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("history"))
        .map_err(|e| e.to_string())
}

fn folder(root: &Path, document: &str) -> PathBuf {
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

fn read_index_in(root: &Path, document: &str) -> Option<String> {
    fs::read_to_string(folder(root, document).join(INDEX)).ok()
}

fn write_index_in(root: &Path, document: &str, json: &str) -> Result<(), String> {
    write_atomic(&folder(root, document).join(INDEX), json)
}

fn read_blob_in(root: &Path, document: &str, hash: &str) -> Option<String> {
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
pub fn history_prune(app: AppHandle, path: String, keep: Vec<String>) -> Result<(), String> {
    prune_in(&root(&app)?, &path, &keep)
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
