//! Fog's phone-only native code (Swift in ios/, Kotlin in android/): the push notification token,
//! and on Android, offering new releases and keeping calls going in the background. Only the app's
//! Rust side calls it; the page can't.

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_fog);

struct Native<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("fog")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let handle = api.register_android_plugin("org.getfog.plugin", "FogPlugin")?;
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_fog)?;
            app.manage(Native(handle));
            Ok(())
        })
        .build()
}

/// Where the server sends this install's pushes: "fcm" (Android), "apns" or "apns-dev" (iOS
/// release / debug builds, which Apple routes through different servers).
#[derive(Serialize)]
pub struct Token {
    pub kind: &'static str,
    pub token: String,
}

/// Ask for notification permission (the first time only) and get this install's push token.
pub async fn push_token<R: Runtime>(app: &AppHandle<R>) -> Option<Token> {
    #[derive(Deserialize)]
    struct Reply {
        token: String,
    }
    let kind = if cfg!(target_os = "android") { "fcm" } else if cfg!(debug_assertions) { "apns-dev" } else { "apns" };
    let r: Reply = app.state::<Native<R>>().0.run_mobile_plugin_async("token", ()).await.ok()?;
    Some(Token { kind, token: r.token })
}

/// A call started or ended. Android: start or stop the foreground service that keeps the microphone
/// (and camera, for video) working while Fog is in the background. iOS needs nothing here: the app's
/// background audio mode keeps the call's audio session running.
pub async fn call_active<R: Runtime>(app: &AppHandle<R>, on: bool, video: bool) {
    #[cfg(target_os = "android")]
    {
        #[derive(Serialize)]
        struct Args {
            on: bool,
            video: bool,
        }
        let _ = app.state::<Native<R>>().0.run_mobile_plugin_async::<()>("call", Args { on, video }).await;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (app, on, video);
}

/// App lock: a 32-byte secret (base64) that only this phone can produce, from its Keychain / Keystore.
/// `bio`: only after Face ID, Touch ID or a fingerprint / face check; `create` makes a new one. Errors
/// are "cancelled", "invalidated" (biometrics changed; the old secret is gone for good) or "failed".
pub async fn lock_secret<R: Runtime>(app: &AppHandle<R>, bio: bool, create: bool) -> Result<String, String> {
    #[derive(Serialize)]
    struct Args {
        bio: bool,
        create: bool,
    }
    #[derive(Deserialize)]
    struct Reply {
        secret: String,
    }
    app.state::<Native<R>>()
        .0
        .run_mobile_plugin_async::<Reply>("secret", Args { bio, create })
        .await
        .map(|r| r.secret)
        .map_err(|e| match e {
            tauri::plugin::mobile::PluginInvokeError::InvokeRejected(r) => r.code.unwrap_or_else(|| "failed".into()),
            _ => "failed".into(),
        })
}

/// Which biometrics can unlock Fog: "face", "touch", "optic" (iOS), "biometric" (Android), or "".
pub async fn lock_biometry<R: Runtime>(app: &AppHandle<R>) -> String {
    #[derive(Deserialize)]
    struct Reply {
        kind: String,
    }
    app.state::<Native<R>>().0.run_mobile_plugin_async::<Reply>("biometry", ()).await.map(|r| r.kind).unwrap_or_default()
}

/// Delete the biometric secret (biometric unlock turned off).
pub async fn lock_forget<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.state::<Native<R>>().0.run_mobile_plugin_async::<()>("forget", ()).await;
}

/// App lock on: keep Fog out of the app switcher's snapshot.
pub async fn lock_privacy<R: Runtime>(app: &AppHandle<R>, on: bool) {
    #[derive(Serialize)]
    struct Args {
        on: bool,
    }
    let _ = app.state::<Native<R>>().0.run_mobile_plugin_async::<()>("privacy", Args { on }).await;
}

/// Match the status and navigation bars to Fog's theme, which can differ from the phone's.
pub async fn set_theme<R: Runtime>(app: &AppHandle<R>, theme: String, dark: bool, bar: String) {
    #[derive(Serialize)]
    struct Args {
        theme: String,
        dark: bool,
        bar: String,
    }
    let _ = app.state::<Native<R>>().0.run_mobile_plugin_async::<()>("theme", Args { theme, dark, bar }).await;
}

/// What another app shared with Fog.
#[derive(Deserialize)]
pub struct Shared {
    pub text: Option<String>,
    pub files: Vec<SharedFile>,
    /// Files that couldn't be read.
    pub failed: u32,
}
#[derive(Deserialize)]
pub struct SharedFile {
    pub path: String,
    pub name: String,
    pub mime: String,
}

/// Android: a share that arrived since we last asked, its files copied into our cache.
#[cfg(target_os = "android")]
pub async fn shared<R: Runtime>(app: &AppHandle<R>) -> Option<Shared> {
    #[derive(Deserialize)]
    struct Reply {
        share: Option<Shared>,
    }
    app.state::<Native<R>>().0.run_mobile_plugin_async::<Reply>("shared", ()).await.ok()?.share
}
