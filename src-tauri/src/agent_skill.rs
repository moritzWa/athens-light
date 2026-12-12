use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::Serialize;
use tauri::{AppHandle, Manager};

// An opt-in instruction file for coding agents: files open here are being edited by a person, so
// change them with targeted edits and never overwrite them from a stale copy. It is copied next to
// the agent's own skills, only for agents that are installed, and only after the user says yes.
const SKILL: &str = include_str!("../../agent-skill/SKILL.md");
const HOOK: &str = include_str!("../../agent-skill/stale-write-guard.py");
const HISTORY: &str = include_str!("../../agent-skill/athens-history");
const FILES: [(&str, &str); 3] = [("SKILL.md", SKILL), ("stale-write-guard.py", HOOK), ("athens-history", HISTORY)];
// Files agents run, so they must be executable.
const EXECUTABLE: [&str; 1] = ["athens-history"];
const STATE: &str = "agent-skill.txt";
const INSTALLED: &str = "installed";
const SKIPPED: &str = "skipped";

// The agent's config folder, and where the skill goes below it.
const AGENTS: [(&str, &str); 2] = [(".claude", ".claude/skills/athens-light"), (".config/opencode", ".config/opencode/skills/athens-light")];

#[derive(Serialize, PartialEq, Debug)]
pub struct Status {
    // "installed", "skipped", or null when the user was never asked.
    answer: Option<String>,
    // Folders the skill goes to: those of the agents installed on this Mac.
    targets: Vec<String>,
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "No home folder".to_string())
}

fn state_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|dir| dir.join(STATE)).map_err(|e| e.to_string())
}

fn targets(home: &Path) -> Vec<PathBuf> {
    AGENTS.iter().filter(|(config, _)| home.join(config).is_dir()).map(|(_, skill)| home.join(skill)).collect()
}

fn answer(state: &Path) -> Option<String> {
    fs::read_to_string(state).ok().map(|text| text.trim().to_string()).filter(|text| !text.is_empty())
}

fn remember(state: &Path, value: &str) -> Result<(), String> {
    fs::create_dir_all(state.parent().ok_or("No folder")?).map_err(|e| e.to_string())?;
    fs::write(state, value).map_err(|e| e.to_string())
}

fn status_in(home: &Path, state: &Path) -> Status {
    Status { answer: answer(state), targets: targets(home).iter().map(|t| t.display().to_string()).collect() }
}

fn copy_files(target: &Path) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|e| e.to_string())?;
    for (name, text) in FILES {
        if fs::read_to_string(target.join(name)).ok().as_deref() != Some(text) {
            fs::write(target.join(name), text).map_err(|e| e.to_string())?;
        }
        if EXECUTABLE.contains(&name) {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(target.join(name), fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn install_in(home: &Path, state: &Path) -> Result<Status, String> {
    for target in targets(home) {
        copy_files(&target)?;
    }
    remember(state, INSTALLED)?;
    Ok(status_in(home, state))
}

// Folders are removed whole, but only the ones this app created: a folder with other files in it stays.
fn uninstall_in(home: &Path, state: &Path) -> Result<Status, String> {
    for (_, skill) in AGENTS {
        let target = home.join(skill);
        for (name, _) in FILES {
            let _ = fs::remove_file(target.join(name));
        }
        let _ = fs::remove_dir(&target);
    }
    remember(state, SKIPPED)?;
    Ok(status_in(home, state))
}

// After an app update, bring the installed copies up to date. Never installs anything new.
fn refresh_in(home: &Path, state: &Path) {
    if answer(state).as_deref() != Some(INSTALLED) {
        return;
    }
    for target in targets(home) {
        if target.is_dir() {
            let _ = copy_files(&target);
        }
    }
}

pub fn refresh(app: &AppHandle) {
    if let (Ok(home), Ok(state)) = (home(), state_file(app)) {
        refresh_in(&home, &state);
    }
}

#[tauri::command]
pub fn agent_skill_status(app: AppHandle) -> Result<Status, String> {
    Ok(status_in(&home()?, &state_file(&app)?))
}

#[tauri::command]
pub fn agent_skill_install(app: AppHandle) -> Result<Status, String> {
    install_in(&home()?, &state_file(&app)?)
}

#[tauri::command]
pub fn agent_skill_uninstall(app: AppHandle) -> Result<Status, String> {
    uninstall_in(&home()?, &state_file(&app)?)
}

#[tauri::command]
pub fn agent_skill_skip(app: AppHandle) -> Result<Status, String> {
    let state = state_file(&app)?;
    remember(&state, SKIPPED)?;
    Ok(status_in(&home()?, &state))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("athens-skill-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn installs_only_for_agents_that_exist_and_only_when_asked() {
        let home = temp();
        let state = home.join("state/agent-skill.txt");
        fs::create_dir_all(home.join(".claude")).unwrap();
        assert_eq!(status_in(&home, &state).answer, None);
        assert!(!home.join(".claude/skills/athens-light").exists());

        let status = install_in(&home, &state).unwrap();
        assert_eq!(status.answer.as_deref(), Some("installed"));
        assert_eq!(status.targets.len(), 1);
        let skill = fs::read_to_string(home.join(".claude/skills/athens-light/SKILL.md")).unwrap();
        assert!(skill.starts_with("---\nname: athens-light"));
        assert!(home.join(".claude/skills/athens-light/stale-write-guard.py").exists());
        // The history command is something agents run.
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(home.join(".claude/skills/athens-light/athens-history")).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111);
        assert!(!home.join(".config/opencode").exists());
    }

    #[test]
    fn installs_for_opencode_too_and_uninstalls_cleanly() {
        let home = temp();
        let state = home.join("state/agent-skill.txt");
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(home.join(".config/opencode")).unwrap();
        install_in(&home, &state).unwrap();
        assert!(home.join(".config/opencode/skills/athens-light/SKILL.md").exists());

        fs::write(home.join(".claude/skills/athens-light/mine.txt"), "mine").unwrap();
        let status = uninstall_in(&home, &state).unwrap();
        assert_eq!(status.answer.as_deref(), Some("skipped"));
        assert!(!home.join(".config/opencode/skills/athens-light").exists());
        assert!(!home.join(".claude/skills/athens-light/SKILL.md").exists());
        assert!(home.join(".claude/skills/athens-light/mine.txt").exists());
    }

    #[test]
    fn an_update_refreshes_installed_copies_but_never_installs() {
        let home = temp();
        let state = home.join("state/agent-skill.txt");
        fs::create_dir_all(home.join(".claude")).unwrap();
        refresh_in(&home, &state);
        assert!(!home.join(".claude/skills/athens-light").exists());

        remember(&state, SKIPPED).unwrap();
        refresh_in(&home, &state);
        assert!(!home.join(".claude/skills/athens-light").exists());

        install_in(&home, &state).unwrap();
        let skill = home.join(".claude/skills/athens-light/SKILL.md");
        fs::write(&skill, "old").unwrap();
        refresh_in(&home, &state);
        assert_eq!(fs::read_to_string(&skill).unwrap(), SKILL);
    }
}
