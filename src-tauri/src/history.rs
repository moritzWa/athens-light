use std::{
    fs,
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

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
