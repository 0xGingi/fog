// Fog's native apps (desktop, iOS, Android) are the web client in a native window. They load only
// bundled files, and the page can call only the native commands below (show a notification, set the
// unread count, get the phone's push token, open a web link in the browser, app lock secrets...). No other Tauri APIs are
// granted (no capabilities). On desktop, updates are handled here, outside the page: signed releases from GitHub,
// verified against the public key in tauri.conf.json before anything installs. iPhones update
// through TestFlight; the Android app offers new APKs itself (plugin/).

use tauri::AppHandle;
#[cfg(desktop)]
use tauri::Manager;
use tauri_plugin_notification::NotificationExt;

#[cfg(desktop)]
use desktop::*;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![notify, set_unread, push_token, open_url, call_active, lock_secret, lock_biometry, lock_forget, lock_privacy, set_theme, shared, shared_read, shared_done]);
    #[cfg(mobile)]
    let builder = builder
        .plugin(tauri_plugin_fog::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            links::watch(app.handle());
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                links::deliver(webview);
            }
        });
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            tray(app.handle())?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    // Offline or a failed check: try again next time.
                    if let Ok(true) = update(&handle).await {
                        break;
                    }
                    tokio::time::sleep(CHECK_EVERY).await;
                }
            });
            Ok(())
        })
        // Closing the window keeps Fog running in the menu bar / tray, like Telegram: messages and
        // calls keep arriving. Quit from the tray menu (or Cmd+Q on macOS).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        });
    builder
        .build(tauri::generate_context!())
        .expect("error while building Fog")
        .run(|_app, _event| {
            // macOS: clicking the Dock icon brings the window back. (Reopen exists only on macOS.)
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                show(_app);
            }
        });
}

/// A native notification for a new message. The page decides what's shown (it can hide previews).
#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) {
    let clip = |s: String, n: usize| s.chars().filter(|c| !c.is_control()).take(n).collect::<String>();
    let _ = app.notification().builder().title(clip(title, 80)).body(clip(body, 240)).show();
}

/// A link the person clicked: open it in their browser (a webview can't open windows of its own). Only
/// http(s), so a message can't make the app run a file or another app's URL scheme.
#[tauri::command]
fn open_url(app: AppHandle, url: String) {
    use tauri_plugin_opener::OpenerExt;
    if let Ok(u) = tauri::Url::parse(&url) {
        if matches!(u.scheme(), "http" | "https") {
            let _ = app.opener().open_url(u.as_str(), None::<&str>);
        }
    }
}

/// Unread count: next to the menu bar icon and on the Dock icon (macOS), in the tray tooltip elsewhere.
#[tauri::command]
fn set_unread(app: AppHandle, count: u32) {
    let count = count.min(99_999);
    #[cfg(desktop)]
    if let Some(tray) = app.tray_by_id(TRAY) {
        if cfg!(target_os = "macos") {
            let _ = tray.set_title((count > 0).then(|| count.to_string()));
        }
        let _ = tray.set_tooltip(Some(if count > 0 { format!("Fog: {count} unread") } else { "Fog".into() }));
    }
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_badge_count((count > 0).then_some(count as i64));
    }
    #[cfg(mobile)]
    let _ = (app, count);
}

/// Phones: this install's push token, so the server can wake it when a message arrives while Fog is
/// closed (asks for notification permission the first time). `on: false` turns push off (an empty
/// token). Desktop: nothing; it stays running in the tray instead.
#[tauri::command]
async fn push_token(app: AppHandle, on: bool) -> Option<serde_json::Value> {
    #[cfg(mobile)]
    {
        if !on {
            return Some(serde_json::json!({ "kind": "", "token": "" }));
        }
        return tauri_plugin_fog::push_token(&app).await.and_then(|t| serde_json::to_value(t).ok());
    }
    #[cfg(desktop)]
    {
        let _ = (app, on);
        None
    }
}

/// A call started or ended (the page holds the microphone for its length). Android keeps Fog
/// running in the background meanwhile, with an ongoing notification. Elsewhere: nothing.
#[tauri::command]
async fn call_active(app: AppHandle, on: bool, video: bool) {
    #[cfg(mobile)]
    tauri_plugin_fog::call_active(&app, on, video).await;
    #[cfg(desktop)]
    let _ = (app, on, video);
}

/// App lock, phones: a secret only this phone's Keychain / Keystore can produce (`bio`: behind Face ID,
/// Touch ID or a fingerprint). Binds the PIN to the device and wraps the data key for biometric unlock.
/// Desktop: not available (the page falls back to a passcode alone, or a passkey in the browser).
#[tauri::command]
async fn lock_secret(app: AppHandle, bio: bool, create: bool) -> Result<String, String> {
    #[cfg(mobile)]
    return tauri_plugin_fog::lock_secret(&app, bio, create).await;
    #[cfg(desktop)]
    {
        let _ = (app, bio, create);
        Err("unsupported".into())
    }
}

#[tauri::command]
async fn lock_biometry(app: AppHandle) -> String {
    #[cfg(mobile)]
    return tauri_plugin_fog::lock_biometry(&app).await;
    #[cfg(desktop)]
    {
        let _ = app;
        String::new()
    }
}

#[tauri::command]
async fn lock_forget(app: AppHandle) {
    #[cfg(mobile)]
    tauri_plugin_fog::lock_forget(&app).await;
    #[cfg(desktop)]
    let _ = app;
}

#[tauri::command]
async fn lock_privacy(app: AppHandle, on: bool) {
    #[cfg(mobile)]
    tauri_plugin_fog::lock_privacy(&app, on).await;
    #[cfg(desktop)]
    let _ = (app, on);
}

/// The page's theme changed: phones match the status and navigation bars (`bar` is the colour next to
/// them, like "#17202a"), desktops the window's title bar. `theme` is "system", "light" or "dark", and
/// `dark` is what that means right now.
#[tauri::command]
async fn set_theme(app: AppHandle, theme: String, dark: bool, bar: String) {
    #[cfg(mobile)]
    tauri_plugin_fog::set_theme(&app, theme, dark, bar).await;
    #[cfg(desktop)]
    {
        let _ = bar;
        // Following the system must really clear the override: the page reads the system's theme through it.
        app.set_theme((theme != "system").then_some(if dark { tauri::Theme::Dark } else { tauri::Theme::Light }));
    }
}

/// Phones: what another app shared with Fog and the page hasn't dealt with yet: text, and the files'
/// names, types and sizes. Desktop: nothing.
#[tauri::command]
async fn shared(app: AppHandle) -> Option<serde_json::Value> {
    #[cfg(mobile)]
    return share::current(&app).await;
    #[cfg(desktop)]
    {
        let _ = app;
        None
    }
}

/// The next part of a shared file, by its place in the list: the page never names a path.
#[tauri::command]
async fn shared_read(id: u32, file: usize, offset: u64) -> Result<tauri::ipc::Response, String> {
    #[cfg(mobile)]
    return share::read(id, file, offset).map(tauri::ipc::Response::new).map_err(|e| e.to_string());
    #[cfg(desktop)]
    {
        let _ = (id, file, offset);
        Err("unsupported".into())
    }
}

/// Sent or cancelled: delete our copies.
#[tauri::command]
async fn shared_done(id: u32) {
    #[cfg(mobile)]
    share::done(id);
    #[cfg(desktop)]
    let _ = id;
}

/// "Share to Fog". Android hands over an intent, which the plugin copies into our cache; iOS copies the
/// files into our Inbox and opens Fog with their URLs. Either way the page picks them up from here
/// once it's unlocked, and they're deleted when it's done.
#[cfg(mobile)]
mod share {
    use std::io::{Error, Read, Result, Seek, SeekFrom};
    use std::sync::Mutex;
    use tauri::AppHandle;
    use tauri_plugin_fog::{Shared, SharedFile};

    const PART: u64 = 4 * 1024 * 1024;
    /// The latest share and its number, so a read meant for the one before can't get this one's files.
    static NOW: Mutex<(u32, Option<Shared>)> = Mutex::new((0, None));

    fn put(s: Shared) {
        let mut now = NOW.lock().unwrap();
        if let Some(old) = now.1.replace(s) {
            delete(&old);
        }
        now.0 += 1;
    }

    fn delete(s: &Shared) {
        for f in &s.files {
            let _ = std::fs::remove_file(&f.path);
        }
    }

    pub async fn current(_app: &AppHandle) -> Option<serde_json::Value> {
        #[cfg(target_os = "android")]
        if let Some(s) = tauri_plugin_fog::shared(_app).await {
            put(s);
        }
        let now = NOW.lock().unwrap();
        let s = now.1.as_ref()?;
        let size = |f: &SharedFile| std::fs::metadata(&f.path).map(|m| m.len()).unwrap_or(0);
        let files: Vec<_> = s.files.iter().map(|f| serde_json::json!({ "name": f.name, "mime": f.mime, "size": size(f) })).collect();
        Some(serde_json::json!({ "id": now.0, "text": s.text, "files": files, "failed": s.failed }))
    }

    pub fn read(id: u32, file: usize, offset: u64) -> Result<Vec<u8>> {
        let path = {
            let now = NOW.lock().unwrap();
            let s = now.1.as_ref().filter(|_| now.0 == id);
            s.and_then(|s| s.files.get(file)).map(|f| f.path.clone()).ok_or_else(|| Error::other("gone"))?
        };
        let mut f = std::fs::File::open(path)?;
        f.seek(SeekFrom::Start(offset))?;
        let mut part = Vec::new();
        f.take(PART).read_to_end(&mut part)?;
        Ok(part)
    }

    pub fn done(id: u32) {
        let mut now = NOW.lock().unwrap();
        if now.0 == id {
            if let Some(s) = now.1.take() {
                delete(&s);
            }
        }
    }

    #[cfg(target_os = "ios")]
    pub fn open(app: &AppHandle, urls: &[tauri::Url]) {
        use tauri::Manager;
        let files: Vec<SharedFile> = urls
            .iter()
            .filter(|u| u.scheme() == "file")
            .filter_map(|u| u.to_file_path().ok())
            .map(|p| SharedFile {
                name: p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                mime: mime(p.extension().and_then(|e| e.to_str()).unwrap_or_default()).into(),
                path: p.to_string_lossy().into_owned(),
            })
            .collect();
        if files.is_empty() {
            return;
        }
        put(Shared { text: None, files, failed: 0 });
        // Already running: tell the page. Just launched: it asks by itself once it's ready.
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.eval("window.dispatchEvent(new Event('fog-share'))");
        }
    }

    /// What the page needs to show a file as a photo, video or audio; anything else goes as a file.
    #[cfg(target_os = "ios")]
    fn mime(ext: &str) -> &'static str {
        match ext.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "heic" => "image/heic",
            "heif" => "image/heif",
            "avif" => "image/avif",
            "mp4" | "m4v" => "video/mp4",
            "mov" => "video/quicktime",
            "m4a" => "audio/mp4",
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "aac" => "audio/aac",
            "pdf" => "application/pdf",
            "txt" => "text/plain",
            _ => "application/octet-stream",
        }
    }
}

/// Phones: invite links (https://getfog.org/app/#add=<account id>, or #join=... for a group) tapped in other apps open Fog
/// (universal links on iOS, app links on Android). The invite goes to the page as its URL fragment,
/// exactly as the link would in a browser; only its own few characters get through.
#[cfg(mobile)]
mod links {
    use std::sync::Mutex;
    use tauri::{AppHandle, Manager, Url, Webview};
    use tauri_plugin_deep_link::DeepLinkExt;

    /// An invite that arrived before the page finished loading (the link launched the app).
    static PENDING: Mutex<Option<String>> = Mutex::new(None);

    pub fn watch(app: &AppHandle) {
        if let Ok(Some(urls)) = app.deep_link().get_current() {
            open(app, &urls);
        }
        let handle = app.clone();
        app.deep_link().on_open_url(move |e| open(&handle, &e.urls()));
    }

    fn open(app: &AppHandle, urls: &[Url]) {
        #[cfg(target_os = "ios")]
        super::share::open(app, urls);
        let Some(id) = urls.iter().find_map(invite) else { return };
        *PENDING.lock().unwrap() = Some(id.clone());
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.eval(script(&id));
        }
    }

    pub fn deliver(webview: &Webview) {
        if let Some(id) = PENDING.lock().unwrap().take() {
            let _ = webview.eval(script(&id));
        }
    }

    fn invite(url: &Url) -> Option<String> {
        let link = url.fragment()?;
        let ok = match link.split_once('=')? {
            ("add", id) => id.len() == 43 && !id.contains('.'),
            ("join", l) => (89..=320).contains(&l.len()), // the page checks the rest (groupLinks.ts)
            _ => false,
        };
        (ok && link.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.=".contains(&b))).then(|| link.to_owned())
    }

    fn script(link: &str) -> String {
        // replace: no history entry, or Android's Back would step through it instead of asking the page.
        format!("location.replace('#{link}')")
    }
}

#[cfg(desktop)]
mod desktop {
    use super::*;
    use std::time::Duration;
    use tauri::image::Image;
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use tauri_plugin_updater::UpdaterExt;

    pub const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);
    pub const TRAY: &str = "main";

    pub fn show(app: &AppHandle) {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }

    /// Menu bar icon (macOS: monochrome template, recoloured for light/dark bars) or tray icon.
    pub fn tray(app: &AppHandle) -> tauri::Result<()> {
        let open = MenuItem::with_id(app, "open", "Open Fog", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "Quit Fog", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&open, &PredefinedMenuItem::separator(app)?, &quit])?;
        let icon = if cfg!(target_os = "macos") { Image::from_bytes(include_bytes!("../icons/tray-template@2x.png"))? } else { app.default_window_icon().cloned().expect("app icon") };
        TrayIconBuilder::with_id(TRAY)
            .icon(icon)
            .icon_as_template(cfg!(target_os = "macos"))
            .tooltip("Fog")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, e| match e.id().as_ref() {
                "open" => show(app),
                "quit" => app.exit(0),
                _ => {}
            })
            .on_tray_icon_event(|tray, e| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                    show(tray.app_handle());
                }
            })
            .build(app)?;
        Ok(())
    }

    /// Download and install a newer release in the background, then offer to restart into it.
    /// Returns true once an update is installed (it applies on the next launch if you choose Later).
    pub async fn update(app: &AppHandle) -> tauri_plugin_updater::Result<bool> {
        let Some(update) = app.updater()?.check().await? else { return Ok(false) };
        update.download_and_install(|_, _| {}, || {}).await?;
        // Hidden in the menu bar: don't pop up; it applies the next time Fog starts.
        let Some(window) = app.get_webview_window("main").filter(|w| w.is_visible().unwrap_or(false)) else { return Ok(true) };
        let handle = app.clone();
        app.dialog()
            .message(format!("Fog {} is installed. Restart now to start using it?", update.version))
            .title("Update ready")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom("Restart now".into(), "Later".into()))
            .parent(&window)
            .show(move |restart| {
                if restart {
                    handle.restart();
                }
            });
        Ok(true)
    }
}
