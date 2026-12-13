mod agent_skill;
mod git;
pub mod history;
pub mod history_cli;
mod images;
mod image_clipboard;
mod image_versions;
mod session;
mod speech;

use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, MenuItemKind, Submenu},
    AppHandle, Emitter, Manager, RunEvent, TitleBarStyle, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use session::{RecentFile, Session, DEFAULT_FONT_SIZE, FONT_SIZES};
use tauri_plugin_dialog::DialogExt;

static NEXT_WINDOW: AtomicUsize = AtomicUsize::new(0);
static EXITING: AtomicBool = AtomicBool::new(false);

const LAUNCHER_RECENT: usize = 6;

#[derive(Default)]
struct OpenFiles(Mutex<HashMap<String, String>>);

struct FontSizeItems(Vec<(u32, CheckMenuItem<tauri::Wry>)>);

fn set_font_size(app: &AppHandle, size: u32) {
    let session = app.state::<Session>();
    session.set_font_size(size);
    let size = session.font_size();
    for (item_size, item) in &app.state::<FontSizeItems>().0 {
        let _ = item.set_checked(*item_size == size);
    }
    for window in app.webview_windows().values() {
        let _ = window.emit_to(window.label(), "font-size", size);
    }
}

fn step_font_size(app: &AppHandle, larger: bool) {
    let current = app.state::<Session>().font_size();
    let next = if larger {
        FONT_SIZES.iter().copied().find(|s| *s > current)
    } else {
        FONT_SIZES.iter().rev().copied().find(|s| *s < current)
    };
    if let Some(next) = next {
        set_font_size(app, next);
    }
}

fn text_size_menu(app: &AppHandle) -> tauri::Result<(Submenu<tauri::Wry>, Vec<(u32, CheckMenuItem<tauri::Wry>)>)> {
    let current = app.state::<Session>().font_size();
    let menu = Submenu::with_id(app, "text-size", "Text Size", true)?;
    menu.append(&MenuItem::with_id(app, "font-bigger", "Bigger", true, Some("CmdOrCtrl+="))?)?;
    menu.append(&MenuItem::with_id(app, "font-smaller", "Smaller", true, Some("CmdOrCtrl+-"))?)?;
    menu.append(&MenuItem::with_id(
        app,
        "font-default",
        format!("Default ({DEFAULT_FONT_SIZE} pt)"),
        true,
        Some("CmdOrCtrl+0"),
    )?)?;
    menu.append(&tauri::menu::PredefinedMenuItem::separator(app)?)?;
    let mut items = Vec::new();
    for size in FONT_SIZES {
        let item = CheckMenuItem::with_id(app, format!("font-{size}"), format!("{size} pt"), true, size == current, None::<&str>)?;
        menu.append(&item)?;
        items.push((size, item));
    }
    Ok((menu, items))
}

#[tauri::command]
fn font_size(session: tauri::State<Session>) -> u32 {
    session.font_size()
}

// NSWindow's represented URL is exposed as AXDocument to accessibility clients
// such as Cronus. A title alone identifies the name, but not the document path.
fn publish_document_url(window: &WebviewWindow, path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    {
        let window = window.clone();
        let path = path.to_path_buf();
        let dispatcher = window.clone();
        if let Err(error) = dispatcher.run_on_main_thread(move || {
            let Ok(native) = window.ns_window() else {
                return;
            };
            let Some(url) = objc2_foundation::NSURL::from_file_path(&path) else {
                return;
            };
            // Tauri owns the NSWindow; keep the WebviewWindow alive and access
            // AppKit only on the main thread.
            let native = unsafe { &*native.cast::<objc2_app_kit::NSWindow>() };
            native.setRepresentedURL(Some(&url));
        }) {
            eprintln!("Could not publish document metadata: {error}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, path);
}

// An overlay title bar without a toolbar gets the compact window buttons, which
// sit hard against the corner of a macOS 26 window. Hosting an empty toolbar
// gives the document windows the regular, inset buttons.
fn use_toolbar_window_controls(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let window = window.clone();
        let dispatcher = window.clone();
        let _ = dispatcher.run_on_main_thread(move || {
            let Ok(native) = window.ns_window() else {
                return;
            };
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                return;
            };
            // Tauri owns the NSWindow; this closure runs on the main thread.
            let native = unsafe { &*native.cast::<objc2_app_kit::NSWindow>() };
            use objc2::MainThreadOnly;
            let name = objc2_foundation::NSString::from_str("AthensLightToolbar");
            let toolbar = objc2_app_kit::NSToolbar::initWithIdentifier(
                objc2_app_kit::NSToolbar::alloc(mtm),
                &name,
            );
            native.setToolbar(Some(&toolbar));
            native.setToolbarStyle(objc2_app_kit::NSWindowToolbarStyle::UnifiedCompact);
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

// Use AppKit's persistent frame storage so positions remain in macOS screen
// coordinates and AppKit can handle a display disappearing between launches.
fn restore_document_frame(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let window = window.clone();
        let dispatcher = window.clone();
        let _ = dispatcher.run_on_main_thread(move || {
            if let Ok(native) = window.ns_window() {
                // Tauri owns this NSWindow; this closure runs on the main thread.
                let native = unsafe { &*native.cast::<objc2_app_kit::NSWindow>() };
                let name = objc2_foundation::NSString::from_str("AthensLightDocument");
                native.setFrameUsingName_force(&name, true);
            }

            // Register after restoration, otherwise the initial default frame
            // could overwrite the saved one. Only document windows use this key.
            let observed = window.clone();
            window.on_window_event(move |event| {
                if matches!(
                    event,
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)
                ) {
                    let window = observed.clone();
                    let dispatcher = window.clone();
                    let _ = dispatcher.run_on_main_thread(move || {
                        if let Ok(native) = window.ns_window() {
                            // Same lifetime and main-thread guarantees as above.
                            let native = unsafe { &*native.cast::<objc2_app_kit::NSWindow>() };
                            let name = objc2_foundation::NSString::from_str("AthensLightDocument");
                            native.saveFrameUsingName(&name);
                        }
                    });
                }
            });
            let _ = window.show();
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window.show();
}

// A file opened from Finder arrives as an Opened event that macOS can deliver
// before setup has registered the Session, so the bookkeeping must not assume it
// exists. restore_session records those early windows once it does.
fn with_session(app: &AppHandle, record: impl FnOnce(&Session)) {
    if let Some(session) = app.try_state::<Session>() {
        record(&session);
    }
}

fn open_path(app: &AppHandle, path: PathBuf) {
    let path = match std::path::absolute(path) {
        Ok(path) => path,
        Err(error) => {
            eprintln!("Could not resolve document path: {error}");
            return;
        }
    };
    let path_str = path.to_string_lossy().to_string();
    if let Some(parent) = path.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    let files = app.state::<OpenFiles>();

    let existing = files
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|(_, p)| **p == path_str)
        .map(|(label, _)| label.clone());
    if let Some(window) = existing.and_then(|label| app.get_webview_window(&label)) {
        with_session(app, |session| session.document_opened(&path_str));
        let _ = window.set_focus();
        return;
    }

    let label = format!("doc-{}", NEXT_WINDOW.fetch_add(1, Ordering::SeqCst));
    files
        .0
        .lock()
        .unwrap()
        .insert(label.clone(), path_str.clone());
    with_session(app, |session| session.document_opened(&path_str));

    let title = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "Athens Light".into());

    let closed_label = label.clone();
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(820.0, 920.0)
        .visible(false)
        .tabbing_identifier("athens-light")
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .build();
    if let Ok(window) = window {
        use_toolbar_window_controls(&window);
        publish_document_url(&window, &path);
        restore_document_frame(&window);
        let handle = app.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                document_window_destroyed(&handle, &closed_label);
            }
        });
    }

    if let Some(launcher) = app.get_webview_window("launcher") {
        let _ = launcher.close();
    }
}

// The window that closes last stays in the saved session, so the next launch
// reopens it. Earlier closes drop out. Quitting never goes through here.
fn document_window_destroyed(app: &AppHandle, label: &str) {
    let files = app.state::<OpenFiles>();
    let (path, others_remain) = {
        let mut open = files.0.lock().unwrap();
        let path = open.remove(label);
        (path, !open.is_empty())
    };
    if let Some(path) = path {
        if others_remain && !EXITING.load(Ordering::SeqCst) {
            with_session(app, |session| session.document_closed(&path));
        }
    }
}

fn restore_session(app: &AppHandle) {
    let session = app.state::<Session>();
    // Documents opened before the Session existed, such as the file that launched the app.
    let early: Vec<String> = app.state::<OpenFiles>().0.lock().unwrap().values().cloned().collect();
    for path in early {
        session.document_opened(&path);
    }
    for path in session.open_documents() {
        if std::path::Path::new(&path).is_file() {
            open_path(app, PathBuf::from(path));
        } else {
            session.forget(&path);
        }
    }
}

fn show_launcher(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("launcher") {
        let _ = window.set_focus();
        return;
    }
    let recent = app.state::<Session>().recent_files(LAUNCHER_RECENT).len() as f64;
    let height = if recent > 0.0 { 340.0 + recent * 44.0 } else { 300.0 };
    let _ = WebviewWindowBuilder::new(app, "launcher", WebviewUrl::App("index.html".into()))
        .title("Athens Light")
        .inner_size(420.0, height)
        .resizable(false)
        .build();
}

fn pick_and_open(app: &AppHandle) {
    let handle = app.clone();
    app.dialog()
        .file()
        .add_filter("Markdown", &["md", "markdown"])
        .pick_file(move |picked| {
            if let Some(path) = picked.and_then(|p| p.into_path().ok()) {
                open_path(&handle, path);
            }
        });
}

fn create_and_open(app: &AppHandle) {
    let handle = app.clone();
    app.dialog()
        .file()
        .add_filter("Markdown", &["md"])
        .set_file_name("Untitled.md")
        .save_file(move |picked| {
            if let Some(mut path) = picked.and_then(|p| p.into_path().ok()) {
                if path.extension().is_none() {
                    path.set_extension("md");
                }
                if !path.exists() {
                    let _ = fs::write(&path, "");
                }
                open_path(&handle, path);
            }
        });
}

#[tauri::command]
fn new_file(app: AppHandle) {
    create_and_open(&app);
}

#[tauri::command]
fn open_file(app: AppHandle) {
    pick_and_open(&app);
}

#[tauri::command]
fn recent_files(session: tauri::State<Session>) -> Vec<RecentFile> {
    session.recent_files(LAUNCHER_RECENT)
}

#[tauri::command]
fn open_recent(app: AppHandle, path: String) {
    open_path(&app, PathBuf::from(path));
}

#[tauri::command]
fn initial_path(window: WebviewWindow, files: tauri::State<OpenFiles>) -> Option<String> {
    files.0.lock().unwrap().get(window.label()).cloned()
}

#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file(
    session: tauri::State<Session>,
    path: String,
    content: String,
) -> Result<(), String> {
    fs::write(&path, content).map_err(|e| e.to_string())?;
    session.document_edited(&path);
    Ok(())
}

#[tauri::command]
async fn pick_image(
    app: AppHandle,
    window: WebviewWindow,
    path: String,
) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter(
            "Images",
            &["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"],
        )
        .blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let source = picked.into_path().map_err(|error| error.to_string())?;
    images::copy_image(std::path::Path::new(&path), &source).map(Some)
}

#[tauri::command]
fn rename_file(
    window: WebviewWindow,
    files: tauri::State<OpenFiles>,
    session: tauri::State<Session>,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let name = new_name.trim();
    if name.is_empty() || name.contains('/') || name.contains(':') || name.starts_with('.') {
        return Err("Invalid name".into());
    }
    let old = PathBuf::from(&path);
    let mut target = old.with_file_name(name);
    if !name.contains('.') {
        target.set_extension("md");
    }
    if target == old {
        return Ok(path);
    }
    let case_only = target.to_string_lossy().to_lowercase() == old.to_string_lossy().to_lowercase();
    if target.exists() && !case_only {
        return Err("A file with that name already exists".into());
    }
    fs::rename(&old, &target).map_err(|e| e.to_string())?;

    let new_path = target.to_string_lossy().to_string();
    session.document_renamed(&path, &new_path);
    history::move_history(window.app_handle(), &path, &new_path);
    files
        .0
        .lock()
        .unwrap()
        .insert(window.label().to_string(), new_path.clone());
    if let Some(file_name) = target.file_name() {
        let _ = window.set_title(&file_name.to_string_lossy());
    }
    publish_document_url(&window, &target);
    Ok(new_path)
}

#[tauri::command]
fn open_url(url: String) {
    if url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:") {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
}

fn copy_file_path(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let app = app.clone();
        let dispatcher = app.clone();
        let _ = dispatcher.run_on_main_thread(move || {
            let Some(window) = app
                .webview_windows()
                .into_values()
                .find(|window| window.is_focused().unwrap_or(false))
            else {
                return;
            };
            let path = app
                .state::<OpenFiles>()
                .0
                .lock()
                .unwrap()
                .get(window.label())
                .cloned();
            let Some(path) = path else {
                return; // The launcher has no file path to copy.
            };
            let clipboard = objc2_app_kit::NSPasteboard::generalPasteboard();
            let path = objc2_foundation::NSString::from_str(&path);
            clipboard.clearContents();
            // This immutable AppKit constant is initialized by the framework.
            let string_type = unsafe { objc2_app_kit::NSPasteboardTypeString };
            if !clipboard.setString_forType(&path, string_type) {
                eprintln!("Could not copy document path to clipboard");
            } else if let Err(error) = window.emit_to(window.label(), "path-copied", ()) {
                eprintln!("Could not show copy confirmation: {error}");
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(OpenFiles::default())
        .invoke_handler(tauri::generate_handler![
            initial_path,
            read_file,
            image_versions::image_versions,
            image_versions::file_version,
            image_versions::file_modified,
            image_versions::file_created,
            history::history_read_index,
            history::history_write_index,
            history::history_read_blob,
            history::history_write_blob,
            history::history_prune,
            write_file,
            git::git_status,
            git::git_commit_info,
            git::git_commit,
            git::git_commit_message,
            git::history_edit_title,
            history::history_export,
            history::history_names,
            history::history_diagnostic,
            pick_image,
            image_clipboard::copy_image_to_clipboard,
            open_url,
            speech::speech_synthesize,
            rename_file,
            new_file,
            open_file,
            recent_files,
            open_recent,
            font_size,
            agent_skill::agent_skill_status,
            agent_skill::agent_skill_install,
            agent_skill::agent_skill_uninstall,
            agent_skill::agent_skill_skip
        ])
        .setup(|app| {
            app.manage(Session::load(
                app.path().app_data_dir()?.join("session.json"),
            ));
            agent_skill::refresh(app.handle());
            let menu = Menu::default(app.handle())?;
            let (text_size, size_items) = text_size_menu(app.handle())?;
            app.manage(FontSizeItems(size_items));
            let new = MenuItem::with_id(app, "new", "New…", true, Some("CmdOrCtrl+N"))?;
            let open = MenuItem::with_id(app, "open", "Open…", true, Some("CmdOrCtrl+O"))?;
            let copy_path = MenuItem::with_id(
                app,
                "copy-path",
                "Copy File Path",
                true,
                Some("CmdOrCtrl+K"),
            )?;
            for item in menu.items()? {
                if let MenuItemKind::Submenu(sub) = item {
                    match sub.text()?.as_str() {
                        "File" => {
                            sub.insert(&new, 0)?;
                            sub.insert(&open, 1)?;
                            sub.insert(&copy_path, 2)?;
                        }
                        "View" => sub.insert(&text_size, 0)?,
                        _ => {}
                    }
                }
            }
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "new" => create_and_open(app),
                "open" => pick_and_open(app),
                "copy-path" => copy_file_path(app),
                "font-bigger" => step_font_size(app, true),
                "font-smaller" => step_font_size(app, false),
                "font-default" => set_font_size(app, DEFAULT_FONT_SIZE),
                id => {
                    if let Some(size) = id.strip_prefix("font-").and_then(|s| s.parse().ok()) {
                        set_font_size(app, size);
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Athens Light");

    app.run(|app, event| match event {
        RunEvent::Ready => {
            restore_session(app);
            // A double-clicked file arrives as an Opened event shortly after Ready.
            let handle = app.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(600));
                if handle.webview_windows().is_empty() {
                    let h = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if h.webview_windows().is_empty() {
                            show_launcher(&h);
                        }
                    });
                }
            });
        }
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            EXITING.store(true, Ordering::SeqCst);
        }
        RunEvent::Opened { urls } => {
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    open_path(app, path);
                }
            }
        }
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => show_launcher(app),
        _ => {}
    });
}
