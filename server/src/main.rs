//! fog-server: authenticates accounts by key, stores prekeys, relays opaque ciphertext.
//! It never sees plaintext and holds no secrets. It does see who messages whom (see README: sealed sender).

mod directory;
mod preview;
mod push;

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::Body;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use hmac::{Hmac, KeyInit, Mac};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64URL};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

const MAX_BODY: usize = 256 * 1024;
const MAX_PREKEYS: usize = 200;
/// Attachments are encrypted client-side (AES-256-GCM, key inside the E2EE message); we only store ciphertext.
const MAX_BLOB: u64 = 110 * 1024 * 1024; // one-request uploads: 100 MB files plus ~5% size-bucket padding
/// Big files (up to 2 GB, plus padding and per-chunk tags) go up in parts and can resume.
const MAX_LARGE_BLOB: u64 = 2200 * 1024 * 1024;
/// One part of a resumable upload (the app sends 4 MB chunks).
const MAX_PART: usize = 16 * 1024 * 1024;
/// Abuse limits.
const UPLOAD_BYTES_PER_DAY: u64 = 4 * 1024 * 1024 * 1024;
/// Upload bytes per network per day, so a batch of fresh accounts can't each bring their own 4 GB.
const UPLOAD_BYTES_PER_IP_DAY: u64 = 32 * 1024 * 1024 * 1024;
/// Smallest charge for a file in a media backup, so tiny ones can't pile up without end.
const MIN_KEPT: u64 = 64 * 1024;
/// Free space the blob volume keeps (it holds the database too): uploads are refused before it fills.
const MIN_FREE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_QUEUED_PER_RECIPIENT: i64 = 10_000;
// Bound both the work per client checkpoint and how far the relay can get ahead
// of a phone saving its backlog. Older clients still get individual messages.
const SYNC_PAGE: usize = 64;
const SYNC_WINDOW: usize = 4;
/// Bytes of undelivered messages per recipient.
const MAX_QUEUED_BYTES: i64 = 256 * 1024 * 1024;
/// One-time prekeys kept per device (the apps keep about 100 EC and 40 Kyber up there).
const MAX_STORED_PREKEYS: i64 = 400;
const MAX_STORED_KYBER: i64 = 200;
/// Open sockets per network (IPv6: per /64) and in all.
const MAX_CONNS_PER_IP: u32 = 200;
const MAX_CONNS: u32 = 100_000;
/// A login for an account that doesn't exist yet has this long to sign up (proof-of-work included).
const SIGNUP_GRACE: Duration = Duration::from_secs(120);
/// Abuse reports kept per reporter (the newest).
const MAX_REPORTS: i64 = 1000;
const MESSAGE_TTL_DAYS: i64 = 30;
/// Devices per account: the main device plus up to four linked ones.
const MAX_DEVICES: i64 = 5;
/// The device a new account starts with, and the one a recovery phrase signs in as. It's the main device
/// until another one takes over (`Req::MakeMain`), so ask `main_device` who that is.
const FIRST_DEVICE: u32 = 1;
/// A new device's link code is good for this long; the app then shows a fresh one.
const LINK_CHANNEL_LIFE: Duration = Duration::from_secs(180);
/// Sender certificates (sealed sender). Short, so a device that's been unlinked can't keep using one
/// for long: sealed sends are anonymous, so this lifetime is the window in which it still can. (Older
/// apps renew theirs when it has under an hour left, so it must stay comfortably over an hour.)
const CERT_LIFE_MS: i64 = 2 * 3_600_000;
const BLOB_TTL_DAYS: u64 = 45;

struct App {
    // ponytail: one global SQLite connection behind a mutex. Fine for thousands of users;
    // move to a pool / Postgres when write contention shows up.
    db: Mutex<Connection>,
    /// Connected devices, keyed "<account>.<device>".
    online: Mutex<HashMap<String, Online>>,
    /// Linking: an approved device slot waiting for the new device's first login (one per account).
    links: Mutex<HashMap<String, Link>>,
    /// Linking: the new device's anonymous socket, waiting for the encrypted transfer, and the
    /// Kyber public key it left for the main device (checked there against a hash in the link code).
    channels: Mutex<HashMap<String, (mpsc::UnboundedSender<String>, Instant, Option<String>)>>,
    blobs: PathBuf,
    /// Upload slots handed out over the authenticated socket: id -> (max size, expiry).
    uploads: Mutex<HashMap<String, (u64, Instant)>>,
    /// Upload slots reserved for a chat backup: id -> (account, expiry).
    backup_slots: Mutex<HashMap<String, (String, Instant)>>,
    /// Bytes of media each account may keep in its backup (0: media backup is off).
    media_limit: u64,
    /// Public hostname for STUN/TURN (defaults to the Host the client connected to).
    ice_host: Option<String>,
    /// Shared secret with coturn (`use-auth-secret`) for short-lived TURN credentials.
    turn_secret: Option<String>,
    limits: Limiter,
    /// Open sockets per network (`ip_key`), and their total under "".
    conns: Mutex<HashMap<String, u32>>,
    /// Leading zero bits of proof-of-work required to create an account.
    pow_bits: u32,
    /// Behind a reverse proxy (Caddy): take the client IP from X-Forwarded-For.
    trust_proxy: bool,
    /// Canonical host logins are bound to (FOG_HOST). Unset (dev): the request's Host header.
    host: Option<String>,
    /// New accounts allowed per IP in a burst (then one per minute).
    signup_burst: f64,
    /// Sealed sender: trust root public key (sent to clients) and the server certificate + key
    /// that sign sender certificates.
    trust_root: Vec<u8>,
    server_cert: Vec<u8>,
    server_key: Vec<u8>,
    /// Key transparency: the public log of who has which username.
    directory: directory::Directory,
    /// Push notifications (APNs / FCM), and the queue of devices to wake.
    pusher: push::Pusher,
    wakes: mpsc::UnboundedSender<(String, u32, bool)>,
}

/// Token buckets keyed by e.g. "send:<account>" or "signup:<ip>": (tokens, last update, when it's full
/// again). A full bucket is the same as no entry, so entries are dropped once refilled, and the map is
/// capped: past the cap, new keys are refused (fail closed) rather than letting anyone grow memory.
// ponytail: in-memory, per process. Move to Redis if fog-server ever runs as several replicas.
struct Limiter(Mutex<HashMap<String, (f64, Instant, Instant)>>, usize);
impl Default for Limiter {
    fn default() -> Self {
        Limiter(Mutex::default(), 500_000)
    }
}

impl Limiter {
    /// Allow one event at `rate` per second with bursts up to `burst`.
    fn allow(&self, key: &str, rate: f64, burst: f64) -> bool {
        self.take(key, rate, burst, 1.0)
    }
    fn take(&self, key: &str, rate: f64, burst: f64, n: f64) -> bool {
        let mut m = self.0.lock().unwrap();
        let now = Instant::now();
        if !m.contains_key(key) && m.len() >= self.1 {
            m.retain(|_, (_, _, full)| *full > now);
            if m.len() >= self.1 {
                return false;
            }
        }
        let (tokens, at, full) = m.entry(key.to_owned()).or_insert((burst, now, now));
        *tokens = (*tokens + now.duration_since(*at).as_secs_f64() * rate).min(burst);
        *at = now;
        let ok = *tokens >= n;
        if ok {
            *tokens -= n;
        }
        // Buckets that never refill (rate 0) are keyed by day, so a day and a bit is enough.
        let secs = if rate > 0.0 { ((burst - *tokens) / rate).min(86_400.0 * 2.0) } else { 90_000.0 };
        *full = now + Duration::from_secs_f64(secs.max(0.0));
        ok
    }
    fn prune(&self) {
        let now = Instant::now();
        self.0.lock().unwrap().retain(|_, (_, _, full)| *full > now);
    }
}

/// Proof-of-work for signup: sha256("fog-pow-v1|<nonce>|<counter>") must start with `bits` zero bits.
fn pow_ok(nonce: &str, counter: u64, bits: u32) -> bool {
    use sha2::Digest;
    let h = sha2::Sha256::digest(format!("fog-pow-v1|{nonce}|{counter}").as_bytes());
    let mut left = bits;
    for byte in h {
        if left == 0 {
            return true;
        }
        let z = byte.leading_zeros().min(left);
        if z < 8 && z < left {
            return false;
        }
        left -= z;
    }
    left == 0
}

/// A connected device: its outbox, and a switch that ends the connection (unlink, or a newer login).
struct Online {
    tx: mpsc::UnboundedSender<String>,
    end: tokio_util::sync::CancellationToken,
    /// A phone app in the background: its socket may linger, but nobody's looking, so push too.
    away: bool,
}

struct Link {
    device: u32,
    token: String,
    expires: Instant,
}

/// Who's asking, for rate limits and signup proof-of-work.
struct Ctx<'a> {
    me: &'a str,
    device: u32,
    /// Device 1's verified main-device key, saved when this login creates the account.
    main: Option<&'a str>,
    /// This login proved the recovery phrase (always as device 1, whichever device is the main one).
    phrase: bool,
    host: &'a str,
    nonce: &'a str,
    ip: IpAddr,
}

/// Same policy as the <meta> tag in index.html, sent as a real header in production.
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

type Shared = Arc<App>;

#[tokio::main]
async fn main() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let db_path = std::env::var("FOG_DB").unwrap_or("fog.db".into());
    let db = Connection::open(&db_path).expect("open db");
    // `fog-server rotate-server-cert <trust-root.key>`: issue a new sealed-sender server certificate.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("rotate-server-cert") {
        return rotate_server_cert(&db, args.get(2).expect("usage: fog-server rotate-server-cert <trust-root.key>"));
    }
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS accounts(
           id TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE, keys TEXT NOT NULL, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS prekeys(
           account TEXT NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY(account, id));
         CREATE TABLE IF NOT EXISTS messages(
           id INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT NOT NULL,
           body TEXT NOT NULL, ts INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS messages_recipient ON messages(recipient, id);
         CREATE TABLE IF NOT EXISTS kyber_prekeys(
           account TEXT NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, sig TEXT NOT NULL, PRIMARY KEY(account, id));
         CREATE TABLE IF NOT EXISTS reports(
           reporter TEXT NOT NULL, reported TEXT NOT NULL, ts INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS reports_pair ON reports(reporter, reported);
         CREATE TABLE IF NOT EXISTS server_keys(name TEXT PRIMARY KEY, value BLOB NOT NULL);
         CREATE TABLE IF NOT EXISTS devices(
           account TEXT NOT NULL, id INTEGER NOT NULL, keys TEXT, name TEXT, created INTEGER NOT NULL,
           seen INTEGER NOT NULL, PRIMARY KEY(account, id));
         CREATE TABLE IF NOT EXISTS push_tokens(
           account TEXT NOT NULL, device INTEGER NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL,
           PRIMARY KEY(account, device));
         CREATE TABLE IF NOT EXISTS media_backup(blob TEXT PRIMARY KEY, account TEXT NOT NULL, size INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS media_backup_account ON media_backup(account);",
    )
    .expect("migrate");
    migrate_devices(&db);
    let blobs = PathBuf::from(std::env::var("FOG_BLOBS").unwrap_or("blobs".into()));
    std::fs::create_dir_all(&blobs).expect("blob dir");
    // Accounts may register an access key that gates sealed (sender-less) delivery to them.
    let _ = db.execute("ALTER TABLE accounts ADD COLUMN access TEXT", []);
    // The blob holding the account's encrypted chat backup (kept past the attachment expiry).
    let _ = db.execute("ALTER TABLE accounts ADD COLUMN backup TEXT", []);
    let (trust_root, server_cert, server_key) = sealed_keys(&db, &std::path::Path::new(&db_path).with_file_name("trust-root.key"));
    let directory = directory::Directory::open(&db).expect("username directory");
    let web_key = web_push_key(&db);
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let (wakes, wake_rx) = mpsc::unbounded_channel();
    let app = Arc::new(App {
        db: Mutex::new(db),
        online: Mutex::default(),
        links: Mutex::default(),
        channels: Mutex::default(),
        blobs,
        uploads: Mutex::default(),
        backup_slots: Mutex::default(),
        media_limit: env("FOG_MEDIA_BACKUP_MB").map_or(1024, |v| v.parse::<u64>().expect("FOG_MEDIA_BACKUP_MB: a number of megabytes")) * 1024 * 1024,
        ice_host: env("FOG_ICE_HOST"),
        turn_secret: env("FOG_TURN_SECRET"),
        limits: Limiter::default(),
        conns: Mutex::default(),
        pow_bits: env("FOG_POW_BITS").and_then(|b| b.parse().ok()).unwrap_or(20),
        trust_proxy: env("FOG_TRUST_PROXY").is_some(),
        host: env("FOG_HOST").map(|h| h.to_ascii_lowercase()),
        signup_burst: env("FOG_SIGNUP_BURST").and_then(|b| b.parse().ok()).unwrap_or(10.0),
        trust_root,
        server_cert,
        server_key,
        directory,
        pusher: push::Pusher::from_env(&web_key),
        wakes,
    });
    tokio::spawn(sweep(app.clone()));
    tokio::spawn(wake_loop(app.clone(), wake_rx));
    let addr = std::env::var("FOG_ADDR").unwrap_or("127.0.0.1:8787".into());
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    // Logins are bound to the server's name. Without FOG_HOST that name comes from the request's
    // Host header, which a relaying server can forge, so only a loopback dev server may go without.
    let public = listener.local_addr().is_ok_and(|a| !a.ip().is_loopback()) || env("FOG_WEB").is_some();
    if app.host.is_none() && public {
        eprintln!("fog-server: set FOG_HOST to your domain (e.g. FOG_HOST=getfog.org). It's required when listening beyond localhost or serving the web app.");
        std::process::exit(1);
    }
    eprintln!("fog-server listening on {addr}");
    // Built-in STUN for development; in production coturn serves STUN and TURN (set FOG_STUN=off).
    let stun = std::env::var("FOG_STUN").unwrap_or("127.0.0.1:3478".into());
    if stun != "off" {
        tokio::spawn(stun_server(stun));
    }
    let mut router = Router::new()
        .route("/ws", get(upgrade))
        .route("/link", get(link_upgrade))
        .route("/blob/{id}", get(get_blob).put(put_blob).layer(DefaultBodyLimit::max(MAX_BLOB as usize)))
        .route("/blob/{id}/offset", get(blob_offset))
        .route("/sealed", post(post_sealed).layer(DefaultBodyLimit::max(MAX_BODY * 2)))
        .route("/sealed/bundles", post(post_sealed_bundles));
    // Production: serve the built web app: landing page at /, app at /app/, hashed assets cached
    // forever, unknown paths a 404 with the landing page.
    if let Some(dir) = env("FOG_WEB").map(PathBuf::from) {
        let assets = Router::new()
            .fallback_service(ServeDir::new(dir.join("assets")))
            .layer(SetResponseHeaderLayer::overriding(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable")));
        // Lets the phone apps open invite links. Apple fetches this extensionless file and wants JSON.
        let aasa = Router::new()
            .route_service("/.well-known/apple-app-site-association", ServeFile::new(dir.join(".well-known/apple-app-site-association")))
            .layer(SetResponseHeaderLayer::overriding(header::CONTENT_TYPE, HeaderValue::from_static("application/json")));
        router = router.merge(aasa).nest("/assets", assets).fallback_service(ServeDir::new(&dir).not_found_service(ServeFile::new(dir.join("index.html"))));
    }
    let h = |k: &'static str, v: &'static str| SetResponseHeaderLayer::if_not_present(HeaderName::from_static(k), HeaderValue::from_static(v));
    let router = router
        // index.html and friends revalidate on every load so a deploy never strands old asset names.
        .layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-cache")))
        .layer(h("content-security-policy", CSP))
        .layer(h("x-content-type-options", "nosniff"))
        .layer(h("referrer-policy", "no-referrer"))
        .layer(h("cross-origin-opener-policy", "same-origin"))
        .layer(h("permissions-policy", "camera=(self), microphone=(self), display-capture=(self), geolocation=(), browsing-topics=()"))
        .layer(cors())
        .with_state(app);
    axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
}

/// Native apps (Tauri) load from their own origin and call /blob and /sealed cross-origin. No cookies
/// exist, so CORS isn't an auth boundary here; it just lets those origins read responses.
fn cors() -> tower_http::cors::CorsLayer {
    use tower_http::cors::{AllowOrigin, CorsLayer};
    let list = std::env::var("FOG_CORS_ORIGINS").ok().unwrap_or("tauri://localhost,http://tauri.localhost".into());
    let origins: Vec<HeaderValue> = list.split(',').filter_map(|o| o.trim().parse().ok()).collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([axum::http::Method::GET, axum::http::Method::PUT, axum::http::Method::POST])
        .allow_headers([header::CONTENT_TYPE])
}

/// Multi-device schema: per-device keys, prekeys and queues. Older databases had one device per
/// account; everything they hold becomes device 1.
fn migrate_devices(db: &Connection) {
    let has = |table: &str, col: &str| db.prepare(&format!("SELECT {col} FROM {table} LIMIT 0")).is_ok();
    let _ = db.execute("ALTER TABLE accounts ADD COLUMN main TEXT", []);
    let _ = db.execute("ALTER TABLE accounts ADD COLUMN next_device INTEGER NOT NULL DEFAULT 2", []);
    // Which device is the main one: it links and unlinks the others.
    let _ = db.execute("ALTER TABLE accounts ADD COLUMN main_device INTEGER NOT NULL DEFAULT 1", []);
    // Linked devices' own login keys (the identity key is shared, so it can't tell devices apart).
    let _ = db.execute("ALTER TABLE devices ADD COLUMN key TEXT", []);
    if !has("messages", "device") {
        db.execute_batch(
            "ALTER TABLE messages ADD COLUMN device INTEGER NOT NULL DEFAULT 1;
             ALTER TABLE messages ADD COLUMN sender_device INTEGER NOT NULL DEFAULT 1;",
        )
        .expect("migrate messages");
    }
    db.execute("CREATE INDEX IF NOT EXISTS messages_device ON messages(recipient, device, id)", []).expect("index");
    db.execute("CREATE INDEX IF NOT EXISTS messages_sender ON messages(recipient, sender)", []).expect("index");
    for (table, cols) in [("prekeys", "id, key"), ("kyber_prekeys", "id, key, sig")] {
        if has(table, "device") {
            continue;
        }
        let def = if table == "prekeys" { "id INTEGER NOT NULL, key TEXT NOT NULL" } else { "id INTEGER NOT NULL, key TEXT NOT NULL, sig TEXT NOT NULL" };
        db.execute_batch(&format!(
            "BEGIN;
             CREATE TABLE {table}_v2(account TEXT NOT NULL, device INTEGER NOT NULL, {def}, PRIMARY KEY(account, device, id));
             INSERT INTO {table}_v2(account, device, {cols}) SELECT account, 1, {cols} FROM {table};
             DROP TABLE {table};
             ALTER TABLE {table}_v2 RENAME TO {table};
             COMMIT;"
        ))
        .expect("migrate prekeys");
    }
    db.execute(
        "INSERT OR IGNORE INTO devices(account, id, keys, name, created, seen) SELECT id, 1, keys, NULL, created, created FROM accounts",
        [],
    )
    .expect("migrate devices");
}

/// Devices that can receive messages (they've uploaded keys).
fn active_devices(db: &Connection, account: &str) -> Vec<u32> {
    let mut st = db.prepare_cached("SELECT id FROM devices WHERE account=? AND keys IS NOT NULL ORDER BY id").expect("query");
    st.query_map([account], |r| r.get(0)).and_then(|rows| rows.collect()).unwrap_or_default()
}

/// Remove a device: its keys, queue and connection. Its owner's other devices refresh their lists.
fn remove_device(app: &App, db: &Connection, account: &str, device: u32) -> Result<(), String> {
    let e = |e: rusqlite::Error| e.to_string();
    db.execute("DELETE FROM devices WHERE account=? AND id=?", params![account, device]).map_err(e)?;
    db.execute("DELETE FROM prekeys WHERE account=? AND device=?", params![account, device]).map_err(e)?;
    db.execute("DELETE FROM kyber_prekeys WHERE account=? AND device=?", params![account, device]).map_err(e)?;
    db.execute("DELETE FROM messages WHERE recipient=? AND device=?", params![account, device]).map_err(e)?;
    db.execute("DELETE FROM push_tokens WHERE account=? AND device=?", params![account, device]).map_err(e)?;
    // Its connection ends right away: it drops whatever was still on its way out, says "unlinked" and
    // closes (see `conn`). Every request after this is refused too (`device_exists`).
    let key = format!("{account}.{device}");
    if let Some(c) = app.online.lock().unwrap().remove(&key) {
        c.end.cancel();
    }
    let mut links = app.links.lock().unwrap();
    if links.get(account).is_some_and(|l| l.device == device) {
        links.remove(account);
    }
    Ok(())
}

/// Delete an account: linked devices are cut off at once, then the account row (freeing its
/// username), the calling device's rows, its backups and the reports it filed go. Reports others
/// filed about it stay. The calling device's connection is left to the app, which wipes itself.
fn delete_account(app: &App, db: &Connection, account: &str, here: u32) -> Result<(), String> {
    let e = |e: rusqlite::Error| e.to_string();
    let devices: Vec<u32> = {
        let mut st = db.prepare("SELECT id FROM devices WHERE account=?").map_err(e)?;
        st.query_map([account], |r| r.get(0)).and_then(|rows| rows.collect()).map_err(e)?
    };
    for d in devices.into_iter().filter(|d| *d != here) {
        remove_device(app, db, account, d)?;
    }
    let (backup, username): (Option<String>, Option<String>) = db.query_row("SELECT backup, username FROM accounts WHERE id=?", [account], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?;
    let media = media_ids(db, account).map_err(e)?;
    let tx = db.unchecked_transaction().map_err(e)?;
    app.directory.forget(db, account, username.as_deref()).map_err(e)?;
    for sql in [
        "DELETE FROM devices WHERE account=?",
        "DELETE FROM prekeys WHERE account=?",
        "DELETE FROM kyber_prekeys WHERE account=?",
        "DELETE FROM messages WHERE recipient=?",
        "DELETE FROM push_tokens WHERE account=?",
        "DELETE FROM reports WHERE reporter=?",
        "DELETE FROM media_backup WHERE account=?",
        "DELETE FROM accounts WHERE id=?",
    ] {
        db.execute(sql, [account]).map_err(e)?;
    }
    tx.commit().map_err(e)?;
    for b in backup.into_iter().chain(media).filter(|b| blob_id_ok(b)) {
        let _ = std::fs::remove_file(app.blobs.join(b));
    }
    Ok(())
}

/// The account's main device. Device-management calls also need the main-device key on record (older
/// accounts get it at first login).
fn is_main(db: &Connection, account: &str, device: u32) -> bool {
    db.query_row("SELECT main IS NOT NULL AND main_device=? FROM accounts WHERE id=?", params![device, account], |r| r.get(0)).unwrap_or(false)
}

fn main_device(db: &Connection, account: &str) -> u32 {
    db.query_row("SELECT main_device FROM accounts WHERE id=?", [account], |r| r.get(0)).unwrap_or(FIRST_DEVICE)
}

/// The device is still on the account. Checked on every request, so an unlinked device can't carry on.
fn device_exists(app: &App, account: &str, device: u32) -> bool {
    app.db.lock().unwrap().query_row("SELECT 1 FROM devices WHERE account=? AND id=?", params![account, device], |_| Ok(())).optional().ok().flatten().is_some()
}

fn push_all(app: &App, account: &str, v: Value) {
    let prefix = format!("{account}.");
    let msg = v.to_string();
    for (k, c) in app.online.lock().unwrap().iter() {
        if k.starts_with(&prefix) {
            let _ = c.tx.send(msg.clone());
        }
    }
}

#[derive(Deserialize)]
struct DeviceMsg {
    device: u32,
    body: String,
}

/// A send must cover exactly the recipient's current devices (minus the sender's own device when
/// writing to yourself), so a stale device list is corrected instead of silently missing a device.
fn check_devices(db: &Connection, to: &str, skip: Option<u32>, msgs: &[DeviceMsg]) -> Result<(), Value> {
    let want: Vec<u32> = active_devices(db, to).into_iter().filter(|d| Some(*d) != skip).collect();
    let got: Vec<u32> = msgs.iter().map(|m| m.device).collect();
    let missing: Vec<u32> = want.iter().copied().filter(|d| !got.contains(d)).collect();
    let extra: Vec<u32> = got.iter().copied().filter(|d| !want.contains(d)).collect();
    let dup = (1..got.len()).any(|i| got[..i].contains(&got[i]));
    if missing.is_empty() && extra.is_empty() && !dup {
        Ok(())
    } else {
        Err(json!({"error": "devices", "missing": missing, "extra": extra}))
    }
}

/// Linking, new-device side: an anonymous socket that receives one end-to-end encrypted transfer
/// from the main device (which scanned this channel's id from a QR code), then closes. The new
/// device may first leave its Kyber public key here for the main device to fetch (`link_kem`).
async fn link_upgrade(ws: WebSocketUpgrade, headers: HeaderMap, ConnectInfo(peer): ConnectInfo<SocketAddr>, State(app): State<Shared>) -> Response {
    let ip = client_ip(&app, &headers, peer);
    if !app.limits.allow(&format!("link:{}", ip_key(ip)), 0.1, 10.0) || !app.limits.allow(&format!("link48:{}", ip_key48(ip)), 0.5, 50.0) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    ws.max_message_size(4096).on_upgrade(move |mut sock| async move {
        let id: String = rand::random::<[u8; 16]>().iter().map(|b| format!("{b:02x}")).collect();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        {
            let mut ch = app.channels.lock().unwrap();
            ch.retain(|_, (_, at, _)| at.elapsed() < LINK_CHANNEL_LIFE);
            if ch.len() >= 10_000 {
                return;
            }
            ch.insert(id.clone(), (tx, Instant::now(), None));
        }
        if send(&mut sock, json!({"t": "channel", "id": id})).await.is_ok() {
            let expire = tokio::time::sleep(LINK_CHANNEL_LIFE);
            tokio::pin!(expire);
            loop {
                tokio::select! {
                    _ = &mut expire => break,
                    body = rx.recv() => {
                        if let Some(body) = body {
                            let _ = send(&mut sock, json!({"t": "provision", "body": body})).await;
                        }
                        break;
                    }
                    m = sock.recv() => match m {
                        Some(Ok(Message::Text(t))) => {
                            let m: Value = serde_json::from_str(&t).unwrap_or_default();
                            let Some(key) = m["key"].as_str().filter(|k| m["t"] == "kem" && small_b64(k, 2200).is_ok()) else { break };
                            if let Some(c) = app.channels.lock().unwrap().get_mut(&id) {
                                c.2 = Some(key.to_owned());
                            }
                            if send(&mut sock, json!({"t": "kem"})).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                        _ => break,
                    },
                }
            }
        }
        app.channels.lock().unwrap().remove(&id);
    })
}

/// Hourly: expire undelivered messages and old attachment blobs, forget stale rate-limit buckets.
async fn sweep(app: Shared) {
    loop {
        {
            let db = app.db.lock().unwrap();
            let cutoff = now_ms() - MESSAGE_TTL_DAYS * 86_400_000;
            if let Err(e) = db.execute("DELETE FROM messages WHERE ts < ?", [cutoff]) {
                eprintln!("sweep: {e}");
            }
        }
        // Backups stay however long it's been: losing your phone is exactly when you need one. (If
        // the list can't be read, nothing is deleted this time.)
        let backups = kept_blobs(&app).inspect_err(|e| eprintln!("sweep: {e}"));
        if let (Ok(backups), Ok(dir)) = (backups, std::fs::read_dir(&app.blobs)) {
            let max_age = Duration::from_secs(BLOB_TTL_DAYS * 86_400);
            for f in dir.flatten() {
                let old = f.metadata().and_then(|m| m.modified()).map(|t| t.elapsed().unwrap_or_default() > max_age).unwrap_or(false);
                let name = f.file_name().to_string_lossy().to_string();
                // Abandoned resumable uploads go after two days.
                let stale_part = name.ends_with(".part") && f.metadata().and_then(|m| m.modified()).map(|t| t.elapsed().unwrap_or_default() > Duration::from_secs(2 * 86_400)).unwrap_or(false);
                if stale_part || (old && !backups.contains(&name)) {
                    let _ = std::fs::remove_file(f.path());
                }
            }
        }
        app.limits.prune();
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

/// Every blob that's part of a backup. Media whose upload never finished is forgotten first, so it
/// doesn't count against its account.
fn kept_blobs(app: &App) -> rusqlite::Result<std::collections::HashSet<String>> {
    let db = app.db.lock().unwrap();
    let media: Vec<String> = db.prepare("SELECT blob FROM media_backup")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
    for id in media {
        let uploading = app.uploads.lock().unwrap().get(&id).is_some_and(|(_, e)| *e > Instant::now());
        if !uploading && !app.blobs.join(&id).is_file() {
            db.execute("DELETE FROM media_backup WHERE blob=?", [&id])?;
        }
    }
    db.prepare("SELECT backup FROM accounts WHERE backup IS NOT NULL UNION SELECT blob FROM media_backup")?.query_map([], |r| r.get(0))?.collect()
}

/// Remove files from an account's media backup: only its own, whatever ids it sends.
fn drop_media(app: &App, db: &Connection, account: &str, ids: &[String]) -> rusqlite::Result<()> {
    for id in ids.iter().filter(|id| blob_id_ok(id)) {
        if db.execute("DELETE FROM media_backup WHERE blob=? AND account=?", params![id, account])? > 0 {
            app.uploads.lock().unwrap().remove(id);
            let _ = std::fs::remove_file(app.blobs.join(id));
        }
    }
    Ok(())
}

fn media_ids(db: &Connection, account: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare("SELECT blob FROM media_backup WHERE account=?")?.query_map([account], |r| r.get(0))?.collect()
}

fn media_used(db: &Connection, account: &str) -> rusqlite::Result<u64> {
    db.query_row("SELECT coalesce(sum(size), 0) FROM media_backup WHERE account=?", [account], |r| r.get::<_, i64>(0)).map(|n| n as u64)
}

/// The server's Web Push key, made on first run. Browsers' subscriptions are tied to it.
fn web_push_key(db: &Connection) -> Vec<u8> {
    if let Some(k) = db.query_row("SELECT value FROM server_keys WHERE name='web_push'", [], |r| r.get(0)).optional().expect("web push key") {
        return k;
    }
    let k = push::new_web_key();
    db.execute("INSERT INTO server_keys(name, value) VALUES('web_push', ?)", [&k]).expect("store web push key");
    k
}

/// Load (or create on first run) the sealed-sender trust root and server certificate.
///
/// The trust root's private key is never kept in the database: on first run it's written once to
/// `trust_file` for you to move offline. The running server only needs the server certificate + key;
/// if those leak, rotate them with `fog-server rotate-server-cert <trust-root.key>`.
fn sealed_keys(db: &Connection, trust_file: &std::path::Path) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let get = |n: &str| db.query_row("SELECT value FROM server_keys WHERE name=?", [n], |r| r.get::<_, Vec<u8>>(0)).optional().ok().flatten();
    // Older databases stored the trust root private key; move it out.
    if let Some(old) = get("trust_priv") {
        write_secret(trust_file, &old);
        db.execute("DELETE FROM server_keys WHERE name='trust_priv'", []).expect("remove trust root from db");
    }
    if let (Some(t), Some(c), Some(k)) = (get("trust_pub"), get("server_cert"), get("server_key")) {
        return (t, c, k);
    }
    let (trust_priv, trust_pub) = fog_core::sealed::new_trust_root();
    let (cert, key) = fog_core::sealed::server_certificate(&trust_priv, 1).expect("server certificate");
    write_secret(trust_file, &trust_priv);
    for (n, v) in [("trust_pub", &trust_pub), ("server_cert", &cert), ("server_key", &key), ("server_key_id", &1u32.to_be_bytes().to_vec())] {
        db.execute("INSERT OR REPLACE INTO server_keys(name, value) VALUES(?, ?)", params![n, v]).expect("store server keys");
    }
    (trust_pub, cert, key)
}

fn write_secret(path: &std::path::Path, bytes: &[u8]) {
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    opts.mode(0o600);
    opts.open(path).and_then(|mut f| f.write_all(bytes)).expect("write trust root key");
    eprintln!(
        "\n  Sealed-sender trust root private key written to {}.\n  Move it OFFLINE (password manager / USB) and delete it from this server.\n  You only need it to run `fog-server rotate-server-cert <file>`.\n",
        path.display()
    );
}

fn rotate_server_cert(db: &Connection, trust_file: &str) {
    let trust_priv = std::fs::read(trust_file).expect("read trust root key");
    let id = db
        .query_row("SELECT value FROM server_keys WHERE name='server_key_id'", [], |r| r.get::<_, Vec<u8>>(0))
        .ok()
        .and_then(|v| v.try_into().ok().map(u32::from_be_bytes))
        .unwrap_or(1)
        + 1;
    let (cert, key) = fog_core::sealed::server_certificate(&trust_priv, id).expect("server certificate");
    for (n, v) in [("server_cert", &cert), ("server_key", &key), ("server_key_id", &id.to_be_bytes().to_vec())] {
        db.execute("INSERT OR REPLACE INTO server_keys(name, value) VALUES(?, ?)", params![n, v]).expect("store server keys");
    }
    println!("Issued server certificate #{id}. Restart fog-server to use it.");
}

/// Prekey bundles for a contact's devices, fetched without logging in (gated by their access key), so
/// a sealed sender repairing a stale device list doesn't reveal who it is.
#[derive(Deserialize)]
struct SealedBundles {
    to: String,
    access: String,
    /// Only these devices (the ones a sealed send was missing). Omitted: every device.
    #[serde(default)]
    devices: Option<Vec<u32>>,
}

/// Does `access` match the account's sealed-sender access key? (Constant time.)
fn access_ok(db: &Connection, to: &str, access: &str) -> bool {
    let key: Option<Option<String>> = db.query_row("SELECT access FROM accounts WHERE id=?", [to], |r| r.get(0)).optional().ok().flatten();
    key.flatten().is_some_and(|a| a.len() == access.len() && a.bytes().zip(access.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0)
}

async fn post_sealed_bundles(State(app): State<Shared>, headers: HeaderMap, ConnectInfo(peer): ConnectInfo<SocketAddr>, body: String) -> Response {
    let ip = client_ip(&app, &headers, peer);
    if !app.limits.allow(&format!("sealed-bundles:{}", ip_key(ip)), 10.0, 300.0) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let Ok(req) = serde_json::from_str::<SealedBundles>(&body) else { return StatusCode::BAD_REQUEST.into_response() };
    if !valid_id(&req.to) || req.access.len() > 64 || req.devices.as_ref().is_some_and(|d| d.len() > MAX_DEVICES as usize) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let db = app.db.lock().unwrap();
    if !access_ok(&db, &req.to, &req.access) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    // Each fetch uses up one-time prekeys, so contacts get a budget per recipient too.
    if !app.limits.allow(&format!("sealed-bundles-to:{}", req.to), 10.0, 300.0) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let active = active_devices(&db, &req.to);
    let devices: Vec<u32> = match req.devices {
        Some(want) => want.into_iter().filter(|d| active.contains(d)).collect(),
        None => active,
    };
    let bundles: Result<Vec<Value>, String> = devices.into_iter().map(|d| Ok(json!({"device": d, "bundle": bundle(&app, &db, &req.to, d, None)?}))).collect();
    match bundles {
        Ok(b) => axum::Json(json!({"bundles": b})).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
struct SealedSend {
    to: String,
    /// One copy per recipient device. (`body` alone: older clients, delivered to device 1.)
    #[serde(default)]
    msgs: Vec<DeviceMsg>,
    #[serde(default)]
    body: Option<String>,
    access: String,
    /// A message worth a push notification (not a receipt or typing). See `wake`.
    #[serde(default)]
    urgent: bool,
    /// An incoming call: the push rings (a ringtone, or a full-screen call screen on Android).
    #[serde(default)]
    call: bool,
}

/// Sealed delivery: no login and no sender. Gated by the recipient's access key, which they only
/// share (end-to-end encrypted) with people they've accepted, so strangers can't use it to spam.
// ponytail: the request still arrives from the sender's IP; a mixnet or relay would hide that too.
async fn post_sealed(State(app): State<Shared>, headers: HeaderMap, ConnectInfo(peer): ConnectInfo<SocketAddr>, body: String) -> Response {
    let ip = client_ip(&app, &headers, peer);
    if !app.limits.allow(&format!("sealed:{}", ip_key(ip)), 20.0, 300.0) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let Ok(req) = serde_json::from_str::<SealedSend>(&body) else { return StatusCode::BAD_REQUEST.into_response() };
    if !valid_id(&req.to) || req.access.len() > 64 {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let msgs = match req.body {
        Some(body) if req.msgs.is_empty() => vec![DeviceMsg { device: FIRST_DEVICE, body }],
        _ => req.msgs,
    };
    // At most one copy per device, checked before the database lock is taken.
    if msgs.len() > MAX_DEVICES as usize || msgs.iter().any(|m| m.body.len() > MAX_BODY) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let ts = now_ms();
    let ids = {
        let db = app.db.lock().unwrap();
        if !access_ok(&db, &req.to, &req.access) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        // Charged only after the access key checks out, so strangers can't drain a contact's bucket.
        if !app.limits.allow(&format!("sealed-to:{}", req.to), 20.0, 300.0) {
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        }
        if let Err(mismatch) = check_devices(&db, &req.to, None, &msgs) {
            return (StatusCode::CONFLICT, axum::Json(mismatch)).into_response();
        }
        if !queue_admits(&db, &req.to, "", &msgs) {
            return StatusCode::INSUFFICIENT_STORAGE.into_response();
        }
        let mut ids = vec![];
        for m in &msgs {
            if db.execute("INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES(?, ?, '', 0, ?, ?)", params![req.to, m.device, m.body, ts]).is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            ids.push(db.last_insert_rowid());
        }
        ids
    };
    for (m, id) in msgs.iter().zip(&ids) {
        push(&app, &req.to, m.device, json!({"t": "msg", "id": id, "from": null, "sealed": true, "body": m.body, "ts": ts}));
        if req.urgent || req.call {
            wake(&app, &req.to, m.device, req.call);
        }
    }
    (StatusCode::CREATED, axum::Json(json!({"ts": ts}))).into_response()
}

fn client_ip(app: &App, headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
    if app.trust_proxy {
        let fwd = headers.get("x-forwarded-for").and_then(|h| h.to_str().ok()).and_then(|v| v.split(',').next()).and_then(|v| v.trim().parse().ok());
        if let Some(ip) = fwd {
            return ip;
        }
    }
    peer.ip()
}

/// Rate-limit key for an address. IPv6 users typically get a whole /64, so limits apply per /64.
fn ip_key(ip: IpAddr) -> String {
    match ip {
        IpAddr::V6(v6) if v6.to_ipv4_mapped().is_none() => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
        IpAddr::V6(v6) => v6.to_ipv4_mapped().unwrap().to_string(),
        v4 => v4.to_string(),
    }
}

/// Coarser key for limits that a whole IPv6 allocation (/48) shares.
fn ip_key48(ip: IpAddr) -> String {
    match ip {
        IpAddr::V6(v6) if v6.to_ipv4_mapped().is_none() => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}::/48", s[0], s[1], s[2])
        }
        other => ip_key(other),
    }
}

/// localhost / 127.0.0.1 / [::1], with or without a port.
fn is_local_host(host: &str) -> bool {
    let name = if host.starts_with('[') { host.split_inclusive(']').next().unwrap_or("") } else { host.rsplit_once(':').map_or(host, |(h, _)| h) };
    matches!(name, "localhost" | "127.0.0.1" | "[::1]")
}

fn is_registered(app: &App, id: &str) -> bool {
    app.db.lock().unwrap().query_row("SELECT 1 FROM accounts WHERE id=?", [id], |_| Ok(())).optional().ok().flatten().is_some()
}

fn valid_id(id: &str) -> bool {
    id.len() == 43 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// Minimal STUN (RFC 5389) binding responder so call setup can learn its public address without
/// asking a third party (e.g. Google's STUN). Media still flows peer to peer.
// In production coturn takes over STUN and adds TURN relaying (see compose.yaml); this is for dev.
async fn stun_server(addr: String) {
    let Ok(sock) = tokio::net::UdpSocket::bind(&addr).await else { return eprintln!("stun: can't bind {addr}") };
    eprintln!("stun listening on {addr}");
    let mut buf = [0u8; 1500];
    loop {
        let Ok((n, from)) = sock.recv_from(&mut buf).await else { continue };
        if let Some(resp) = stun_response(&buf[..n], from) {
            let _ = sock.send_to(&resp, from).await;
        }
    }
}

const STUN_COOKIE: u32 = 0x2112_A442;

fn stun_response(req: &[u8], from: std::net::SocketAddr) -> Option<Vec<u8>> {
    // Binding request: type 0x0001, magic cookie, 12-byte transaction id.
    if req.len() < 20 || req[0..2] != [0, 1] || req[4..8] != STUN_COOKIE.to_be_bytes() {
        return None;
    }
    let txid = &req[8..20];
    let port = from.port() ^ (STUN_COOKIE >> 16) as u16;
    let mut attr = vec![0u8];
    match from.ip() {
        std::net::IpAddr::V4(ip) => {
            attr.push(1);
            attr.extend_from_slice(&port.to_be_bytes());
            attr.extend_from_slice(&(u32::from(ip) ^ STUN_COOKIE).to_be_bytes());
        }
        std::net::IpAddr::V6(ip) => {
            attr.push(2);
            attr.extend_from_slice(&port.to_be_bytes());
            let key: Vec<u8> = STUN_COOKIE.to_be_bytes().iter().chain(txid).copied().collect();
            attr.extend(ip.octets().iter().zip(key).map(|(a, k)| a ^ k));
        }
    }
    let mut out = vec![0x01, 0x01];
    out.extend_from_slice(&((attr.len() + 4) as u16).to_be_bytes());
    out.extend_from_slice(&STUN_COOKIE.to_be_bytes());
    out.extend_from_slice(txid);
    out.extend_from_slice(&[0x00, 0x20]); // XOR-MAPPED-ADDRESS
    out.extend_from_slice(&(attr.len() as u16).to_be_bytes());
    out.extend(attr);
    Some(out)
}

/// Free bytes on the volume holding `dir` (None where we can't tell).
#[cfg(unix)]
fn disk_free(dir: &std::path::Path) -> Option<u64> {
    rustix::fs::statvfs(dir).ok().map(|s| s.f_bavail.saturating_mul(s.f_frsize))
}
#[cfg(not(unix))]
fn disk_free(_: &std::path::Path) -> Option<u64> {
    None
}

fn blob_id_ok(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[derive(Deserialize)]
struct PartQuery {
    offset: Option<u64>,
}

/// Store an encrypted attachment. The id must come from an `upload` RPC (single use, 10 min).
/// With `?offset=`, one part of a resumable upload (big files): parts must arrive in order, and the
/// blob appears once the reserved size is reached.
// Blobs expire after BLOB_TTL_DAYS (see `sweep`). ponytail: local disk; object storage when it outgrows one host.
async fn put_blob(Path(id): Path<String>, State(app): State<Shared>, axum::extract::Query(q): axum::extract::Query<PartQuery>, body: Body) -> StatusCode {
    if let Some(offset) = q.offset {
        return put_part(&app, &id, offset, body).await;
    }
    let slot = app.uploads.lock().unwrap().remove(&id);
    let Some((max, _)) = slot.filter(|(_, e)| *e > Instant::now()) else { return StatusCode::FORBIDDEN };
    let part = app.blobs.join(format!("{id}.part"));
    let Ok(mut file) = tokio::fs::File::create(&part).await else { return StatusCode::INTERNAL_SERVER_ERROR };
    let mut stream = body.into_data_stream();
    let mut written = 0u64;
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            let _ = tokio::fs::remove_file(&part).await;
            return StatusCode::BAD_REQUEST;
        };
        written += chunk.len() as u64;
        if written > max || file.write_all(&chunk).await.is_err() {
            let _ = tokio::fs::remove_file(&part).await;
            return StatusCode::PAYLOAD_TOO_LARGE;
        }
    }
    if file.flush().await.is_err() || tokio::fs::rename(&part, app.blobs.join(&id)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    StatusCode::CREATED
}

async fn put_part(app: &App, id: &str, offset: u64, body: Body) -> StatusCode {
    if !blob_id_ok(id) {
        return StatusCode::NOT_FOUND;
    }
    // The slot is taken out while a part is written, so two parts can't write at once.
    let slot = app.uploads.lock().unwrap().remove(id);
    let Some((size, expires)) = slot.filter(|(_, e)| *e > Instant::now()) else { return StatusCode::FORBIDDEN };
    let put_back = |app: &App| app.uploads.lock().unwrap().insert(id.to_owned(), (size, expires));
    let part = app.blobs.join(format!("{id}.part"));
    let have = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
    if offset != have {
        put_back(app);
        return StatusCode::CONFLICT; // the app asks /offset and carries on from there
    }
    let Ok(mut file) = tokio::fs::OpenOptions::new().create(true).append(true).open(&part).await else {
        put_back(app);
        return StatusCode::INTERNAL_SERVER_ERROR;
    };
    let mut stream = body.into_data_stream();
    let mut written = 0usize;
    let mut ok = true;
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            ok = false;
            break;
        };
        written += chunk.len();
        if written > MAX_PART || have + written as u64 > size || file.write_all(&chunk).await.is_err() {
            ok = false;
            break;
        }
    }
    if !ok || file.flush().await.is_err() {
        // A part arrives whole or not at all, so the upload resumes on a part boundary.
        let _ = file.set_len(have).await;
        put_back(app);
        return StatusCode::BAD_REQUEST;
    }
    if have + written as u64 == size {
        return if tokio::fs::rename(&part, app.blobs.join(id)).await.is_ok() { StatusCode::CREATED } else { StatusCode::INTERNAL_SERVER_ERROR };
    }
    put_back(app);
    StatusCode::ACCEPTED
}

/// How much of a resumable upload has arrived (404 once it's finished or the slot has expired).
async fn blob_offset(Path(id): Path<String>, State(app): State<Shared>) -> Response {
    let live = app.uploads.lock().unwrap().get(&id).is_some_and(|(_, e)| *e > Instant::now());
    if !blob_id_ok(&id) || !live {
        return StatusCode::NOT_FOUND.into_response();
    }
    let have = tokio::fs::metadata(app.blobs.join(format!("{id}.part"))).await.map(|m| m.len()).unwrap_or(0);
    axum::Json(json!({ "offset": have })).into_response()
}

/// Anyone with the id can fetch the ciphertext; without the key from the message it's useless.
/// Downloads come out of a budget per network (about 7 GB an hour, 8 GB at once), so a known id can't be
/// used to make the server read and send the same big file over and over.
async fn get_blob(Path(id): Path<String>, State(app): State<Shared>, headers: HeaderMap, ConnectInfo(peer): ConnectInfo<SocketAddr>) -> Response {
    if !blob_id_ok(&id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(file) = tokio::fs::File::open(app.blobs.join(&id)).await else { return StatusCode::NOT_FOUND.into_response() };
    let len = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let mb = (len as f64 / 1_048_576.0).ceil().max(1.0);
    if !app.limits.take(&format!("blob-read:{}", ip_key(client_ip(&app, &headers, peer))), 2.0, 8192.0, mb) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream".to_string()),
            (header::CONTENT_LENGTH, len.to_string()),
            (header::CACHE_CONTROL, "private, max-age=31536000, immutable".to_string()),
        ],
        Body::from_stream(tokio_util::io::ReaderStream::new(file)),
    )
        .into_response()
}

async fn upgrade(ws: WebSocketUpgrade, headers: HeaderMap, ConnectInfo(peer): ConnectInfo<SocketAddr>, State(app): State<Shared>) -> Response {
    let host = headers.get("host").and_then(|h| h.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    // Logins sign the server's host so a malicious server can't relay our challenge to another
    // one. That only holds if this server decides its own name rather than trusting the header.
    let host = match &app.host {
        Some(canon) if *canon != host => return StatusCode::MISDIRECTED_REQUEST.into_response(),
        Some(canon) => canon.clone(),
        // Dev mode (no FOG_HOST): only local names, so a proxy that forwards any Host can't make
        // us accept a login signed for some other server.
        None if is_local_host(&host) => host,
        None => return StatusCode::MISDIRECTED_REQUEST.into_response(),
    };
    let ip = client_ip(&app, &headers, peer);
    if !app.limits.allow(&format!("conn:{}", ip_key(ip)), 1.0, 30.0) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let Some(slot) = ConnSlot::take(&app, ip) else { return StatusCode::TOO_MANY_REQUESTS.into_response() };
    ws.max_message_size(MAX_BODY * 2).on_upgrade(move |sock| async move {
        let _slot = slot;
        if let Err(e) = conn(app, sock, host, ip).await {
            eprintln!("conn closed: {e}");
        }
    })
}

/// An open socket, counted against its network's and the server's limits until it's dropped. (Only
/// in memory, like the rate limits: just a count per network while its sockets are open.)
struct ConnSlot(Shared, String);

impl ConnSlot {
    fn take(app: &Shared, ip: IpAddr) -> Option<ConnSlot> {
        let key = ip_key(ip);
        slot_take(&mut app.conns.lock().unwrap(), &key, MAX_CONNS_PER_IP, MAX_CONNS).then(|| ConnSlot(app.clone(), key))
    }
}

impl Drop for ConnSlot {
    fn drop(&mut self) {
        slot_release(&mut self.0.conns.lock().unwrap(), &self.1);
    }
}

/// Count one more socket for `key` (and in all, under ""), unless that's past either limit.
fn slot_take(conns: &mut HashMap<String, u32>, key: &str, per_key: u32, total: u32) -> bool {
    if conns.get("").copied().unwrap_or(0) >= total || conns.get(key).copied().unwrap_or(0) >= per_key {
        return false;
    }
    for k in ["", key] {
        *conns.entry(k.to_owned()).or_default() += 1;
    }
    true
}

fn slot_release(conns: &mut HashMap<String, u32>, key: &str) {
    for k in ["", key] {
        if let Some(n) = conns.get_mut(k) {
            *n -= 1;
            if *n == 0 {
                conns.remove(k);
            }
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

/// Verify a libsignal XEdDSA signature: convert the X25519 key to its Ed25519 form (sign bit is
/// carried in the top bit of the signature) and run a strict Ed25519 verification.
fn verify(id: &str, msg: &[u8], sig: &[u8]) -> bool {
    let (Ok(Ok(pk)), Ok(mut sig)) = (B64URL.decode(id).map(<[u8; 32]>::try_from), <[u8; 64]>::try_from(sig)) else {
        return false;
    };
    let Some(ed) = curve25519_dalek::MontgomeryPoint(pk).to_edwards(sig[63] >> 7) else {
        return false;
    };
    sig[63] &= 0x7f;
    ed25519_dalek::VerifyingKey::from_bytes(&ed.compress().0)
        .and_then(|vk| vk.verify_strict(msg, &ed25519_dalek::Signature::from_bytes(&sig)))
        .is_ok()
}

/// Bytes the client signs to log in. Binding the Host it connected to stops a malicious
/// server from relaying our challenge to log in elsewhere as the user.
fn auth_message(host: &str, nonce: &str) -> Vec<u8> {
    format!("fog-auth-v1|{host}|{nonce}").into_bytes()
}

#[derive(Deserialize)]
struct Auth {
    id: String,
    sig: String,
    #[serde(default = "first_device")]
    device: u32,
    /// Device 1: the main-device public key and a signature with it over the same challenge.
    #[serde(default)]
    main: Option<String>,
    #[serde(default)]
    msig: Option<String>,
    /// A new linked device's first login: the token the main device got from `link_begin`.
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    name: Option<String>,
    /// Linked devices: their own login key (registered with the link token) and a signature with it.
    #[serde(default)]
    dkey: Option<String>,
    #[serde(default)]
    dsig: Option<String>,
    /// Opt in to paged replay and acknowledgements of explicit message ids.
    #[serde(default)]
    sync: bool,
}

fn first_device() -> u32 {
    FIRST_DEVICE
}

/// Device 1's login. `recorded`: None when the account doesn't exist yet, Some(None) for an account that
/// never recorded a main-device key. Ok(Some(key)): record that key for such an account.
fn main_login(recorded: Option<Option<&str>>, claimed: Option<&str>, signed: impl Fn(&str) -> bool, legacy_ok: bool) -> Result<Option<String>, &'static str> {
    match recorded {
        Some(Some(key)) => signed(key).then_some(None).ok_or("bad_auth"),
        // Signing up: the account doesn't exist yet. Its main-device key must sign this login, and is
        // recorded when the account is created.
        None => matches!(claimed, Some(key) if signed(key)).then_some(None).ok_or("bad_auth"),
        // An account from before main-device keys that never recorded one. Accepting a key now would let
        // anyone holding just the identity key (a linked or stolen device) claim the main device, so it's
        // refused, unless this server still has such accounts and opts in to migrate them, and the account
        // never linked a device (`never_linked`; the caller folds that into `legacy_ok`).
        Some(None) if legacy_ok => match claimed {
            Some(key) if signed(key) => Ok(Some(key.to_string())),
            _ => Err("bad_auth"),
        },
        Some(None) => Err("bad_auth"),
    }
}

/// The account has never had a linked device: none on it now, and no device id ever handed out (ids
/// aren't reused, so an unlinked device leaves `next_device` past 2). Only then is everyone holding its
/// identity key the main device or its recovery phrase, which is what makes recording a main-device key
/// from an identity-key login safe for a legacy account (see `main_login`).
fn never_linked(db: &Connection, account: &str) -> bool {
    db.query_row(
        "SELECT next_device <= 2 AND NOT EXISTS(SELECT 1 FROM devices WHERE account=?1 AND id != 1) FROM accounts WHERE id=?1",
        [account],
        |r| r.get(0),
    )
    .unwrap_or(false)
}

/// Which devices may log in. Every device holds the identity key, so that alone can't tell them
/// apart: device 1 must also sign with the main-device key (derived from the recovery phrase, which
/// linked devices never get), and linked devices must be on the account's device list. Device 1 can
/// itself have become a linked device, with a login key like theirs. True: the phrase was proven.
fn authorize(app: &App, me: &str, auth: &Auth, challenge: &[u8]) -> Result<bool, &'static str> {
    let db = app.db.lock().unwrap();
    if !(1..=127).contains(&auth.device) {
        return Err("bad_auth");
    }
    let main: Option<Option<String>> = db.query_row("SELECT main FROM accounts WHERE id=?", [me], |r| r.get(0)).optional().map_err(|_| "bad_auth")?;
    // `msig` decides, so an app too old to send either is told "bad_auth", not that it was unlinked.
    if auth.device == FIRST_DEVICE && (auth.msig.is_some() || auth.dsig.is_none()) {
        let signed = |key: &str| auth.msig.as_ref().and_then(|s| B64.decode(s).ok()).is_some_and(|s| verify(key, challenge, &s));
        let legacy_ok = std::env::var_os("FOG_LEGACY_MAIN_LOGIN").is_some() && never_linked(&db, me);
        let record = main_login(main.as_ref().map(|m| m.as_deref()), auth.main.as_deref(), signed, legacy_ok)?;
        if let Some(key) = record {
            db.execute("UPDATE accounts SET main=? WHERE id=? AND main IS NULL", params![key, me]).map_err(|_| "bad_auth")?;
        }
        return Ok(true);
    }
    // Linked devices sign with their own login key, so knowing the identity key isn't enough to
    // sign in as one (for instance, from a device that's been unlinked).
    let device_signed = |key: &str| auth.dsig.as_ref().and_then(|s| B64.decode(s).ok()).is_some_and(|s| verify(key, challenge, &s));
    let known: Option<Option<String>> = db.query_row("SELECT key FROM devices WHERE account=? AND id=?", params![me, auth.device], |r| r.get(0)).optional().map_err(|_| "bad_auth")?;
    if let Some(key) = known {
        return match key {
            Some(key) if device_signed(&key) => Ok(false),
            _ => Err("unlinked"),
        };
    }
    let mut links = app.links.lock().unwrap();
    let ok = links.get(me).is_some_and(|l| l.device == auth.device && l.expires > Instant::now() && auth.token.as_deref() == Some(l.token.as_str()));
    let Some(dkey) = auth.dkey.as_ref().filter(|k| ok && valid_id(k) && device_signed(k)) else { return Err("unlinked") };
    links.remove(me);
    let name: Option<String> = auth.name.as_ref().map(|n| n.chars().take(64).collect());
    db.execute("INSERT INTO devices(account, id, keys, name, created, seen, key) VALUES(?, ?, NULL, ?, ?, ?, ?)", params![me, auth.device, name, now_ms(), now_ms(), dkey])
        .map_err(|_| "bad_auth")?;
    Ok(false)
}

async fn conn(app: Shared, mut sock: WebSocket, host: String, ip: IpAddr) -> Result<(), String> {
    let nonce = B64.encode(rand::random::<[u8; 32]>());
    send(&mut sock, json!({"t": "challenge", "nonce": nonce})).await?;

    let first = tokio::time::timeout(Duration::from_secs(15), sock.recv()).await.map_err(|_| "auth timeout")?;
    let Some(Ok(Message::Text(text))) = first else { return Err("no auth".into()) };
    let auth: Auth = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let sig = B64.decode(&auth.sig).map_err(|e| e.to_string())?;
    let challenge = auth_message(&host, &nonce);
    if !verify(&auth.id, &challenge, &sig) {
        send(&mut sock, json!({"t": "error", "error": "bad_auth"})).await?;
        return Err("bad auth".into());
    }
    let phrase = match authorize(&app, &auth.id, &auth, &challenge) {
        Ok(phrase) => phrase,
        Err(why) => {
            send(&mut sock, json!({"t": "error", "error": why})).await?;
            return Err(why.into());
        }
    };
    let me = auth.id.clone();
    let device = auth.device;
    // Devices name themselves ("Chrome on macOS") so the device list is readable.
    if let Some(name) = auth.name.as_ref().map(|n| n.chars().take(64).collect::<String>()) {
        let _ = app.db.lock().unwrap().execute("UPDATE devices SET name=? WHERE account=? AND id=?", params![name, me, device]);
    }
    // authorize() checked msig against `main`.
    let main_key = auth.main.clone().filter(|_| phrase);
    let key = format!("{me}.{device}");

    // A newer connection for the same device replaces this one.
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let end = tokio_util::sync::CancellationToken::new();
    if let Some(old) = app.online.lock().unwrap().insert(key.clone(), Online { tx: tx.clone(), end: end.clone(), away: false }) {
        old.end.cancel();
    }
    // However this connection ends (even on an early error), it leaves the online list; otherwise a
    // dead entry would look like an open app and its pushes would stop.
    let _leave = Leave { app: app.clone(), key: key.clone(), tx: tx.clone() };

    let (username, registered, prekeys, kyber, upto, queued) = {
        let db = app.db.lock().unwrap();
        // Unlinked after authorize() but before it joined the online list (so unlinking couldn't end
        // it): it gets nothing. Checked under the same lock as the queue read, so from here on an
        // unlink finds this connection and ends it.
        if !phrase && db.query_row("SELECT 1 FROM devices WHERE account=? AND id=?", params![me, device], |_| Ok(())).optional().map_err(|e| e.to_string())?.is_none() {
            return Err("unlinked".into());
        }
        let username: Option<Option<String>> = db
            .query_row("SELECT username FROM accounts WHERE id=?", [&me], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        let prekeys: i64 = db
            .query_row("SELECT count(*) FROM prekeys WHERE account=? AND device=?", params![me, device], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let kyber: i64 = db
            .query_row("SELECT count(*) FROM kyber_prekeys WHERE account=? AND device=?", params![me, device], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let _ = db.execute("UPDATE devices SET seen=? WHERE account=? AND id=?", params![now_ms(), me, device]);
        // The backlog is what's queued now; anything newer comes through the outbox.
        let (upto, queued): (i64, i64) = db
            .query_row("SELECT coalesce(max(id), 0), count(*) FROM messages WHERE recipient=? AND device=?", params![me, device], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?;
        (
            username.clone().flatten(),
            username.is_some(),
            prekeys,
            kyber,
            upto,
            queued,
        )
    };
    let mut ready = json!({"t": "ready", "registered": registered, "device": device, "username": username, "prekeys": prekeys, "kyber": kyber, "pow": app.pow_bits, "trust": B64.encode(&app.trust_root), "vapid": app.pusher.web_key(), "media": app.media_limit});
    if auth.sync {
        ready["sync"] = json!({"total": queued, "now": now_ms()});
    }
    send(&mut sock, ready).await?;
    let mut after = 0;
    let mut replaying = queued > 0;
    let mut outstanding = Vec::new();
    // A login for an account that doesn't exist yet stays only long enough to sign up.
    let mut signed_up = registered;
    let grace = tokio::time::sleep(SIGNUP_GRACE);
    tokio::pin!(grace);

    loop {
        tokio::select! {
            // Keep reading RPCs while replaying. In particular pings, device
            // lookups and acks must work before the last page reaches a phone.
            // Live deliveries wait in rx until the login snapshot has been sent.
            () = std::future::ready(()), if replaying && outstanding.len() < SYNC_WINDOW && !end.is_cancelled() => {
                let page = queue_page(&app.db.lock().unwrap(), &me, device, after, upto).map_err(|e| e.to_string())?;
                if let Some(last) = page.last() {
                    after = last["id"].as_i64().unwrap_or(upto);
                }
                replaying = !page.is_empty() && after < upto;
                if auth.sync {
                    if !page.is_empty() {
                        outstanding.push(after);
                    }
                    // A page can be empty when the remaining rows expired or
                    // another connection acknowledged them during sign-in.
                    if !end.is_cancelled() {
                        send(&mut sock, json!({"t": "sync", "msgs": page, "done": !replaying})).await?;
                    }
                } else {
                    for m in page {
                        if end.is_cancelled() {
                            break;
                        }
                        send(&mut sock, m).await?;
                    }
                }
            },
            incoming = sock.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    // Link previews do network IO, so they run off the socket loop and reply via the outbox.
                    if let Ok(p) = serde_json::from_str::<PreviewReq>(&text) {
                        if p.t == "preview" && p.url.len() <= 2048 {
                            // Admitted before any work is queued: a few at a time per account, a bounded
                            // number in all, so slow sites can't stall everyone's previews.
                            let ticket = (app.limits.allow(&format!("preview:{me}"), 0.5, 20.0)
                                && app.limits.allow(&format!("preview-ip:{}", ip_key(ip)), 1.0, 40.0)
                                && is_registered(&app, &me))
                                .then(|| preview::admit(&me))
                                .flatten();
                            let Some(ticket) = ticket else {
                                let _ = tx.send(json!({ "rid": p.rid, "error": "slow_down" }).to_string());
                                continue;
                            };
                            let tx = tx.clone();
                            tokio::spawn(async move {
                                let mut out = preview::fetch(&p.url, ticket).await.map(|v| json!({ "preview": v })).unwrap_or_else(|e| json!({ "error": e }));
                                out["rid"] = p.rid.into();
                                let _ = tx.send(out.to_string());
                            });
                            continue;
                        }
                    }
                    let reply = handle(&app, &Ctx { me: &me, device, main: main_key.as_deref(), phrase, host: &host, nonce: &nonce, ip }, &text);
                    if let Some(id) = reply["acked"].as_i64() {
                        outstanding.retain(|last| *last != id);
                    }
                    if let Err(e) = send(&mut sock, reply).await { break Err(e) }
                }
                Some(Ok(Message::Close(_))) | None => break Ok(()),
                Some(Ok(_)) => {}
                Some(Err(e)) => break Err(e.to_string()),
            },
            out = rx.recv(), if !replaying => match out {
                // Ended while this was waiting: not sent (the next turn of the loop closes up).
                Some(_) if end.is_cancelled() => {}
                Some(text) => if let Err(e) = sock.send(Message::Text(text.into())).await { break Err(e.to_string()) },
                None => break Ok(()),
            },
            // Unlinked, or replaced by a newer login: anything still in the outbox is dropped (a newer
            // connection replays the queue itself; an unlinked device gets nothing more), then go.
            _ = end.cancelled() => {
                if !device_exists(&app, &me, device) {
                    let _ = send(&mut sock, json!({"t": "unlinked"})).await;
                }
                break Ok(());
            }
            _ = &mut grace, if !signed_up => {
                if !is_registered(&app, &me) {
                    break Ok(());
                }
                signed_up = true;
            }
        }
    }
}

/// One bounded page of a device's queue after `after`, up to `upto`, oldest first.
fn queue_page(db: &Connection, me: &str, device: u32, after: i64, upto: i64) -> rusqlite::Result<Vec<Value>> {
    let mut st = db.prepare_cached("SELECT id, sender, sender_device, body, ts FROM messages WHERE recipient=? AND device=? AND id>? AND id<=? ORDER BY id LIMIT ?")?;
    let mut rows = st.query(params![me, device, after, upto, SYNC_PAGE as i64])?;
    let (mut page, mut bytes) = (vec![], 0);
    while bytes < 256 * 1024 {
        let Some(r) = rows.next()? else { break };
        let from: String = r.get(1)?;
        let body: String = r.get(3)?;
        bytes += body.len() + 100;
        let sealed = from.is_empty();
        page.push(json!({"t": "msg", "id": r.get::<_, i64>(0)?, "from": if sealed { Value::Null } else { from.into() },
                         "dev": r.get::<_, u32>(2)?, "sealed": sealed, "body": body, "ts": r.get::<_, i64>(4)?}));
    }
    Ok(page)
}

/// Takes a connection off the online list when it ends, unless a newer one for the device took its place.
struct Leave {
    app: Shared,
    key: String,
    tx: mpsc::UnboundedSender<String>,
}
impl Drop for Leave {
    fn drop(&mut self) {
        let mut online = self.app.online.lock().unwrap();
        if online.get(&self.key).is_some_and(|c| c.tx.same_channel(&self.tx)) {
            online.remove(&self.key);
        }
    }
}

async fn send(sock: &mut WebSocket, v: Value) -> Result<(), String> {
    sock.send(Message::Text(Utf8Bytes::from(v.to_string()))).await.map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct SignedKey {
    id: u32,
    #[serde(rename = "pub")]
    key: String,
    sig: String,
}

#[derive(Deserialize)]
struct OneTimeKey {
    id: u32,
    #[serde(rename = "pub")]
    key: String,
}

#[derive(Deserialize)]
struct KeysUp {
    reg: u32,
    spk: SignedKey,
    kpk: SignedKey,
    #[serde(default)]
    pks: Vec<OneTimeKey>,
    /// One-time post-quantum prekeys, used before the last-resort `kpk`.
    #[serde(default)]
    kpks: Vec<SignedKey>,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
enum Req {
    /// Upload identity-signed prekeys. `replace` wipes old one-time keys (new device / restore).
    Keys {
        keys: KeysUp,
        #[serde(default)]
        replace: bool,
        /// Proof-of-work counter, required when this call creates the account.
        #[serde(default)]
        pow: Option<u64>,
    },
    Username { name: String },
    Lookup { name: String },
    Profile { id: String },
    /// Key transparency: the username log, from an entry on.
    KtLog { from: i64 },
    /// Key transparency: the entries about our own username.
    KtMine { name: String },
    /// One device's prekey bundle (device 1 if omitted).
    Bundle {
        id: String,
        #[serde(default)]
        device: Option<u32>,
    },
    /// Every device's bundle (yours: all but this device).
    Bundles { id: String },
    /// One copy per recipient device. (`body` alone: older clients, delivered to device 1.)
    Send {
        to: String,
        #[serde(default)]
        msgs: Vec<DeviceMsg>,
        #[serde(default)]
        body: Option<String>,
        /// Worth a push notification (a message or a call, not a receipt or typing).
        #[serde(default)]
        urgent: bool,
        /// An incoming call. Sent in the open, it wakes them like a message but doesn't ring (see `handle`).
        #[serde(default)]
        call: bool,
    },
    Ack { id: i64 },
    AckBatch { ids: Vec<i64> },
    /// Reserve a one-time slot to upload an encrypted attachment of at most `size` bytes.
    Upload {
        size: u64,
        /// For a chat backup: only a slot reserved this way can become the account's backup.
        #[serde(default)]
        backup: bool,
        /// For the media backup (main device): kept until dropped, and counted against its limit.
        #[serde(default)]
        keep: bool,
    },
    /// Media backup: how much room it uses. `drop` takes files out of it, `clear` all of them (main
    /// device); `list` says which it holds.
    Media {
        #[serde(default)]
        drop: Vec<String>,
        #[serde(default)]
        clear: bool,
        #[serde(default)]
        list: bool,
    },
    /// STUN/TURN servers for calls, with short-lived TURN credentials.
    Ice,
    /// Flag an account for abuse review.
    Report { id: String },
    /// A sender certificate for sealed sending (valid `CERT_LIFE_MS`).
    Cert,
    /// Register the access key that gates sealed delivery to us.
    Access { key: String },
    /// Your devices.
    Devices,
    /// Main device: approve linking one new device. Returns its device id and a one-time token.
    LinkBegin,
    /// Make the calling device the main one. `sig`: the main-device key's signature over this
    /// connection's nonce and the device id, so only someone with the recovery phrase can.
    MakeMain { sig: String },
    /// Device 1, no longer the main device: the login key it signs in with from now on.
    DeviceKey { key: String },
    /// Main device: the Kyber public key the new device left on its link channel.
    LinkKem { channel: String },
    /// Main device: hand the encrypted transfer to the new device's link channel.
    Provision { channel: String, body: String },
    /// Main device: remove any linked device. Linked devices: remove themselves.
    Unlink { device: u32 },
    /// Where to send push notifications for this device ("apns", "apns-dev" or "fcm" for phone apps,
    /// "web" with a push address for browsers; an empty token turns them off).
    Push { kind: String, token: String },
    /// Phone apps: the app went to the background (or came back).
    Away { away: bool },
    /// Chat backup: with `id` (main device), the uploaded blob that is now the backup; without,
    /// which blob holds it. It's encrypted with a key from the recovery phrase: opaque to us.
    Backup {
        #[serde(default)]
        id: Option<String>,
    },
    /// Main device: delete the account and everything the server holds for it (Play requires this).
    DeleteAccount,
}

#[derive(Deserialize)]
struct PreviewReq {
    rid: u64,
    t: String,
    url: String,
}

#[derive(Deserialize)]
struct Rpc {
    rid: u64,
    #[serde(flatten)]
    req: Req,
}

fn handle(app: &App, cx: &Ctx, text: &str) -> Value {
    let me = cx.me;
    let rpc: Rpc = match serde_json::from_str(text) {
        Ok(r) => r,
        Err(e) => return json!({"error": format!("bad request: {e}")}),
    };
    // (bucket, events per second, burst). Generous for people, tight for scripts.
    let (bucket, rate, burst) = match &rpc.req {
        Req::Send { .. } => ("send", 20.0, 200.0),
        Req::Lookup { .. } | Req::Profile { .. } => ("lookup", 1.0, 60.0),
        Req::Bundle { .. } | Req::Bundles { .. } => ("bundle", 1.0, 100.0),
        // Fetching a link channel's Kyber key is a read: it doesn't use up the allowance for linking itself.
        Req::Devices | Req::LinkKem { .. } => ("devices", 1.0, 30.0),
        Req::LinkBegin | Req::Provision { .. } | Req::Unlink { .. } | Req::MakeMain { .. } | Req::DeviceKey { .. } => ("link", 0.05, 10.0),
        Req::Upload { keep: true, .. } => ("keep", 1.0, 60.0),
        Req::Media { .. } => ("media", 0.2, 20.0),
        Req::Upload { .. } => ("upload", 0.5, 60.0),
        Req::Keys { .. } => ("keys", 0.2, 10.0),
        // Every change is an entry all clients download, so ten a day.
        Req::Username { .. } => ("username", 10.0 / 86_400.0, 10.0),
        Req::KtLog { .. } | Req::KtMine { .. } => ("kt", 1.0, 100.0),
        Req::Report { .. } => ("report", 0.05, 5.0),
        Req::Ice => ("ice", 0.2, 10.0),
        // Roomy: an older app whose clock runs fast renews before every sealed send. Minting one is cheap.
        Req::Cert => ("cert", 1.0, 60.0),
        Req::Access { .. } => ("access", 0.1, 10.0),
        Req::Ack { .. } | Req::AckBatch { .. } => ("ack", 50.0, 2000.0),
        Req::Push { .. } => ("push", 0.2, 10.0),
        Req::Away { .. } => ("away", 1.0, 60.0),
        Req::Backup { .. } => ("backup", 0.01, 10.0),
        Req::DeleteAccount => ("link", 0.05, 10.0),
    };
    if !app.limits.allow(&format!("{bucket}:{me}"), rate, burst) {
        return json!({"rid": rpc.rid, "error": "slow_down"});
    }
    // Keys are free to make, so everything but signing up needs a registered (proof-of-work) account,
    // and the lookups worth scripting (usernames, prekey bundles) are also capped per network.
    if !matches!(rpc.req, Req::Keys { .. } | Req::Ack { .. } | Req::AckBatch { .. }) && !is_registered(app, me) {
        return json!({"rid": rpc.rid, "error": "not_registered"});
    }
    // The phrase can restore or delete the account without being on its device list. Nothing else.
    let owner = cx.phrase && matches!(rpc.req, Req::Keys { .. } | Req::DeleteAccount | Req::Devices);
    if !owner && !device_exists(app, me, cx.device) {
        return json!({"rid": rpc.rid, "error": "unlinked"});
    }
    if matches!(rpc.req, Req::Username { .. }) && cx.device != main_device(&app.db.lock().unwrap(), me) {
        return json!({"rid": rpc.rid, "error": "main_only"});
    }
    if matches!(rpc.req, Req::Lookup { .. } | Req::Profile { .. } | Req::Bundle { .. } | Req::Bundles { .. }) && !app.limits.allow(&format!("{bucket}-ip:{}", ip_key(cx.ip)), 3.0, 300.0) {
        return json!({"rid": rpc.rid, "error": "slow_down"});
    }
    if matches!(rpc.req, Req::Username { .. }) && !app.limits.allow(&format!("username-ip:{}", ip_key(cx.ip)), 1.0 / 60.0, app.signup_burst * 3.0) {
        return json!({"rid": rpc.rid, "error": "slow_down"});
    }
    if let Req::Send { to, .. } = &rpc.req {
        // Checked before it becomes part of a limiter key: arbitrary strings would grow the limiter.
        if !valid_id(to) {
            return json!({"rid": rpc.rid, "error": "not_found"});
        }
        if !app.limits.allow(&format!("send-to:{me}:{to}"), 5.0, 100.0) {
            return json!({"rid": rpc.rid, "error": "slow_down"});
        }
    }
    let mut out = match rpc.req {
        Req::Send { to, msgs, body, urgent, call } => {
            let msgs = match body {
                Some(body) if msgs.is_empty() => vec![DeviceMsg { device: FIRST_DEVICE, body }],
                _ => msgs,
            };
            // A call still wakes their phone, but only as a message: a ringing push is for sealed sends,
            // which need the access key they share only with people they've accepted (and rotate when
            // they block someone). Anyone can send in the open, so here `call` is just the sender's word.
            send_msg(app, cx, &to, &msgs, urgent || call)
        }
        Req::Away { away } => {
            if let Some(c) = app.online.lock().unwrap().get_mut(&format!("{me}.{}", cx.device)) {
                c.away = away;
            }
            Ok(json!({}))
        }
        Req::Ice => Ok(ice(app, me, cx.host)),
        Req::LinkKem { channel } => {
            if !is_main(&app.db.lock().unwrap(), me, cx.device) {
                Err("main_only".into())
            } else {
                app.channels.lock().unwrap().get(&channel).and_then(|c| c.2.clone()).map(|key| json!({ "key": key })).ok_or_else(|| "gone".to_string())
            }
        }
        Req::Provision { channel, body } => {
            if !is_main(&app.db.lock().unwrap(), me, cx.device) {
                Err("main_only".into())
            } else if body.len() > MAX_BODY {
                Err("too_large".into())
            } else {
                match app.channels.lock().unwrap().remove(&channel) {
                    Some((tx, ..)) => tx.send(body).map(|_| json!({})).map_err(|_| "gone".to_string()),
                    None => Err("gone".into()),
                }
            }
        }
        Req::Cert => fog_core::sealed::sender_certificate(&app.server_cert, &app.server_key, me, cx.device, (now_ms() + CERT_LIFE_MS) as u64)
            .map(|c| json!({ "cert": B64.encode(c), "expires": now_ms() + CERT_LIFE_MS })),
        req => {
            let db = app.db.lock().unwrap();
            rpc_db(&db, app, cx, req)
        }
    }
    .unwrap_or_else(|e| json!({"error": e}));
    out["rid"] = rpc.rid.into();
    out
}

/// TURN REST API credentials (what coturn's `use-auth-secret` expects): valid for 24h, tied to the account.
fn turn_credential(secret: &str, user: &str) -> String {
    let mut mac = Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(user.as_bytes());
    B64.encode(mac.finalize().into_bytes())
}

fn ice(app: &App, me: &str, host: &str) -> Value {
    let h = app.ice_host.clone().unwrap_or_else(|| host.rsplit_once(':').map_or(host, |(h, _)| h).to_owned());
    match &app.turn_secret {
        Some(secret) => {
            let user = format!("{}:{me}", now_ms() / 1000 + 86400);
            let credential = turn_credential(secret, &user);
            json!({ "servers": [
                { "urls": [format!("stun:{h}:3478")] },
                { "urls": [format!("turn:{h}:3478?transport=udp"), format!("turn:{h}:3478?transport=tcp")], "username": user, "credential": credential }
            ]})
        }
        None => json!({ "servers": [{ "urls": [format!("stun:{h}:3478")] }] }),
    }
}

fn valid_username(n: &str) -> bool {
    let b = n.as_bytes();
    (3..=32).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

fn small_b64(s: &str, max: usize) -> Result<(), String> {
    if s.len() > max || B64.decode(s).is_err() { Err("bad key".into()) } else { Ok(()) }
}

fn rpc_db(db: &Connection, app: &App, cx: &Ctx, req: Req) -> Result<Value, String> {
    let me = cx.me;
    let e = |e: rusqlite::Error| e.to_string();
    match req {
        Req::Keys { keys, replace, pow } => {
            small_b64(&keys.spk.key, 64)?;
            small_b64(&keys.spk.sig, 128)?;
            small_b64(&keys.kpk.key, 2200)?; // Kyber1024 public key: 1569 bytes
            small_b64(&keys.kpk.sig, 128)?;
            if keys.pks.len() > MAX_PREKEYS {
                return Err("too many prekeys".into());
            }
            for k in &keys.pks {
                small_b64(&k.key, 64)?;
            }
            if keys.kpks.len() > 100 {
                return Err("too many prekeys".into());
            }
            for k in &keys.kpks {
                small_b64(&k.key, 2200)?;
                small_b64(&k.sig, 128)?;
            }
            // New accounts cost a little CPU (proof-of-work) and are capped per IP.
            let exists = db.query_row("SELECT 1 FROM accounts WHERE id=?", [me], |_| Ok(())).optional().map_err(e)?.is_some();
            if !exists && !cx.phrase {
                return Err("not_registered".into());
            }
            if !exists {
                if !pow.is_some_and(|c| pow_ok(cx.nonce, c, app.pow_bits)) {
                    return Err("pow_required".into());
                }
                if !app.limits.allow(&format!("signup:{}", ip_key(cx.ip)), 1.0 / 60.0, app.signup_burst) {
                    return Err("signup_limit".into());
                }
            }
            let stored = json!({"reg": keys.reg,
                "spk": {"id": keys.spk.id, "pub": keys.spk.key, "sig": keys.spk.sig},
                "kpk": {"id": keys.kpk.id, "pub": keys.kpk.key, "sig": keys.kpk.sig}});
            if !exists {
                db.execute("INSERT INTO accounts(id, keys, created, main) VALUES(?1, '{}', ?2, ?3)", params![me, now_ms(), cx.main]).map_err(e)?;
            }
            // The recovery phrase on a new install: a new account, or one being restored.
            let fresh = !exists || (cx.phrase && replace);
            if fresh {
                db.execute(
                    "INSERT INTO devices(account, id, keys, created, seen) VALUES(?1, ?2, ?3, ?4, ?4)
                     ON CONFLICT(account, id) DO UPDATE SET keys=excluded.keys, key=NULL",
                    params![me, cx.device, stored.to_string(), now_ms()],
                )
                .map_err(e)?;
                db.execute("UPDATE accounts SET main_device=? WHERE id=?", params![cx.device, me]).map_err(e)?;
            // Any other device only updates its own row: once unlinked it can't put itself back.
            } else if db.execute("UPDATE devices SET keys=? WHERE account=? AND id=?", params![stored.to_string(), me, cx.device]).map_err(e)? == 0 {
                return Err("unlinked".into());
            }
            if replace {
                db.execute("DELETE FROM prekeys WHERE account=? AND device=?", params![me, cx.device]).map_err(e)?;
                db.execute("DELETE FROM kyber_prekeys WHERE account=? AND device=?", params![me, cx.device]).map_err(e)?;
                // A fresh main device (new account, or restored from the recovery phrase) signs out
                // every linked device, as in Signal: that's how you recover a lost or stolen one.
                if fresh {
                    app.links.lock().unwrap().remove(me);
                    let others: Vec<u32> = active_devices(db, me).into_iter().chain(pending_devices(db, me)).filter(|d| *d != cx.device).collect();
                    for d in others {
                        remove_device(app, db, me, d)?;
                    }
                }
            }
            for k in keys.pks {
                db.execute("INSERT OR REPLACE INTO prekeys(account, device, id, key) VALUES(?, ?, ?, ?)", params![me, cx.device, k.id, k.key])
                    .map_err(e)?;
            }
            for k in keys.kpks {
                db.execute("INSERT OR REPLACE INTO kyber_prekeys(account, device, id, key, sig) VALUES(?, ?, ?, ?, ?)", params![me, cx.device, k.id, k.key, k.sig])
                    .map_err(e)?;
            }
            trim_prekeys(db, me, cx.device).map_err(e)?;
            push_all(app, me, json!({"t": "devices"}));
            Ok(json!({}))
        }
        Req::Username { name } => {
            let name = name.to_lowercase();
            if !valid_username(&name) {
                return Err("invalid_username".into());
            }
            let old: Option<String> = db.query_row("SELECT username FROM accounts WHERE id=?", [me], |r| r.get(0)).optional().map_err(e)?.flatten();
            if old.as_deref() == Some(&name) {
                return Ok(json!({"username": name}));
            }
            // The change and its entries in the public log go together, or not at all.
            let tx = db.unchecked_transaction().map_err(e)?;
            match db.execute("UPDATE accounts SET username=? WHERE id=?", params![name, me]) {
                Ok(0) => Err("not_registered".into()),
                Ok(_) => {
                    if let Some(old) = old {
                        app.directory.append(db, &old.to_lowercase(), "").map_err(e)?;
                    }
                    app.directory.append(db, &name, me).map_err(e)?;
                    tx.commit().map_err(e)?;
                    Ok(json!({"username": name}))
                }
                Err(rusqlite::Error::SqliteFailure(f, _)) if f.code == rusqlite::ErrorCode::ConstraintViolation => {
                    Err("taken".into())
                }
                Err(x) => Err(x.to_string()),
            }
        }
        // Both say which account a username means, so both come with what's needed to check it in the log.
        Req::Lookup { name } => {
            let (id, username): (String, String) = db
                .query_row("SELECT id, username FROM accounts WHERE username=?", [name.trim_start_matches('@')], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(e)?
                .ok_or("not_found")?;
            let kt = app.directory.proof(db, &username.to_lowercase()).map_err(e)?;
            Ok(json!({"id": id, "username": username, "kt": kt}))
        }
        Req::Profile { id } => {
            let username: Option<String> = db.query_row("SELECT username FROM accounts WHERE id=?", [&id], |r| r.get(0)).optional().map_err(e)?.ok_or("not_found")?;
            let kt = username.as_ref().map(|u| app.directory.proof(db, &u.to_lowercase())).transpose().map_err(e)?;
            Ok(json!({"id": id, "username": username, "kt": kt}))
        }
        Req::KtLog { from } => app.directory.log(db, from).map_err(e),
        Req::KtMine { name } => {
            if !valid_username(&name) {
                return Err("invalid_username".into());
            }
            app.directory.mine(db, me, &name).map_err(e)
        }
        Req::Bundle { id, device } => Ok(json!({"bundle": bundle(app, db, &id, device.unwrap_or(FIRST_DEVICE), Some(me))?})),
        Req::Bundles { id } => {
            let devices: Vec<u32> = active_devices(db, &id).into_iter().filter(|d| !(id == me && *d == cx.device)).collect();
            if devices.is_empty() && id != me {
                return Err("not_found".into());
            }
            let bundles: Result<Vec<Value>, String> = devices.into_iter().map(|d| Ok(json!({"device": d, "bundle": bundle(app, db, &id, d, Some(me))?}))).collect();
            Ok(json!({"bundles": bundles?}))
        }
        Req::Ack { id } => {
            db.execute("DELETE FROM messages WHERE id=? AND recipient=? AND device=?", params![id, me, cx.device]).map_err(e)?;
            Ok(json!({}))
        }
        Req::AckBatch { ids } => {
            // Never delete through a high water mark. A client acknowledges
            // only the exact ids committed locally, scoped to this device.
            if ids.is_empty() || ids.len() > SYNC_PAGE || ids.iter().any(|id| *id <= 0) {
                return Err("bad ack".into());
            }
            let tx = db.unchecked_transaction().map_err(e)?;
            {
                let mut del = tx
                    .prepare_cached("DELETE FROM messages WHERE id=? AND recipient=? AND device=?")
                    .map_err(e)?;
                for id in &ids {
                    del.execute(params![id, me, cx.device]).map_err(e)?;
                }
            }
            tx.commit().map_err(e)?;
            Ok(json!({ "acked": ids.last() }))
        }
        Req::Devices => {
            let mut st = db.prepare("SELECT id, name, created, seen, keys IS NOT NULL FROM devices WHERE account=? ORDER BY id").map_err(e)?;
            let list: Vec<Value> = st
                .query_map([me], |r| Ok(json!({"id": r.get::<_, u32>(0)?, "name": r.get::<_, Option<String>>(1)?, "created": r.get::<_, i64>(2)?, "seen": r.get::<_, i64>(3)?, "ready": r.get::<_, bool>(4)?})))
                .and_then(|rows| rows.collect())
                .map_err(e)?;
            Ok(json!({"devices": list, "me": cx.device, "main": main_device(db, me)}))
        }
        Req::MakeMain { sig } => {
            let key: Option<String> = db.query_row("SELECT main FROM accounts WHERE id=?", [me], |r| r.get(0)).map_err(e)?;
            let msg = format!("fog-main-v1|{}|{}|{}", cx.host, cx.nonce, cx.device);
            let signed = B64.decode(&sig).is_ok_and(|s| key.is_some_and(|k| verify(&k, msg.as_bytes(), &s)));
            // A device that hasn't uploaded its keys can't receive anything yet.
            if !signed || !active_devices(db, me).contains(&cx.device) {
                return Err("not_allowed".into());
            }
            db.execute("UPDATE accounts SET main_device=? WHERE id=?", params![cx.device, me]).map_err(e)?;
            // A device the previous main one was about to link needs approving again.
            app.links.lock().unwrap().remove(me);
            push_all(app, me, json!({"t": "devices"}));
            Ok(json!({}))
        }
        Req::DeviceKey { key } => {
            if !cx.phrase || main_device(db, me) == cx.device || !valid_id(&key) {
                return Err("not_allowed".into());
            }
            db.execute("UPDATE devices SET key=? WHERE account=? AND id=?", params![key, me, cx.device]).map_err(e)?;
            Ok(json!({}))
        }
        Req::LinkBegin => {
            if !is_main(db, me, cx.device) {
                return Err("main_only".into());
            }
            let count: i64 = db.query_row("SELECT count(*) FROM devices WHERE account=?", [me], |r| r.get(0)).map_err(e)?;
            if count >= MAX_DEVICES {
                return Err("too_many_devices".into());
            }
            // Device ids aren't reused: contacts may still hold a session with an unlinked one.
            let device: u32 = db.query_row("SELECT next_device FROM accounts WHERE id=?", [me], |r| r.get(0)).map_err(e)?;
            if device > 127 {
                return Err("too_many_devices".into());
            }
            db.execute("UPDATE accounts SET next_device=? WHERE id=?", params![device + 1, me]).map_err(e)?;
            let token = B64URL.encode(rand::random::<[u8; 24]>());
            app.links.lock().unwrap().insert(me.to_owned(), Link { device, token: token.clone(), expires: Instant::now() + Duration::from_secs(600) });
            Ok(json!({"device": device, "token": token}))
        }
        Req::DeleteAccount => {
            if !cx.phrase && !is_main(db, me, cx.device) {
                return Err("main_only".into());
            }
            delete_account(app, db, me, cx.device)?;
            Ok(json!({}))
        }
        Req::Unlink { device } => {
            if device == main_device(db, me) || (device != cx.device && !is_main(db, me, cx.device)) {
                return Err("not_allowed".into());
            }
            remove_device(app, db, me, device)?;
            push_all(app, me, json!({"t": "devices"}));
            Ok(json!({}))
        }
        Req::Upload { size, backup, keep } => {
            // A chat backup is text (attachments aren't in it) and goes up in one request.
            if size == 0 || size > MAX_LARGE_BLOB || ((backup || keep) && size > MAX_BLOB) {
                return Err("too_large".into());
            }
            if keep {
                if !is_main(db, me, cx.device) {
                    return Err("main_only".into());
                }
                if media_used(db, me).map_err(e)? + size.max(MIN_KEPT) > app.media_limit {
                    return Err("backup_full".into());
                }
            }
            let mut slots = app.uploads.lock().unwrap();
            slots.retain(|_, (_, e)| *e > Instant::now());
            // The volume keeps room for the database (and the uploads already promised).
            let promised: u64 = slots.values().map(|(n, _)| n).sum();
            if disk_free(&app.blobs).is_some_and(|free| free < MIN_FREE_BYTES + promised + size) {
                return Err("server_full".into());
            }
            let day = now_ms() / 86_400_000;
            if !app.limits.take(&format!("bytes-ip:{}:{day}", ip_key(cx.ip)), 0.0, UPLOAD_BYTES_PER_IP_DAY as f64, size as f64)
                || !app.limits.take(&format!("bytes:{me}:{day}"), 0.0, UPLOAD_BYTES_PER_DAY as f64, size as f64)
            {
                return Err("quota".into());
            }
            let id: String = rand::random::<[u8; 16]>().iter().map(|b| format!("{b:02x}")).collect();
            // Big uploads go in resumable parts, which may take a while on a slow connection.
            let life = if size > MAX_BLOB { 86_400 } else { 600 };
            slots.insert(id.clone(), (size, Instant::now() + Duration::from_secs(life)));
            if keep {
                db.execute("INSERT INTO media_backup(blob, account, size) VALUES(?, ?, ?)", params![id, me, size.max(MIN_KEPT) as i64]).map_err(e)?;
            }
            if backup {
                let mut b = app.backup_slots.lock().unwrap();
                b.retain(|_, (_, e)| *e > Instant::now());
                b.insert(id.clone(), (me.to_owned(), Instant::now() + Duration::from_secs(3600)));
            }
            Ok(json!({"id": id}))
        }
        Req::Media { drop, clear, list } => {
            if clear || !drop.is_empty() {
                if !is_main(db, me, cx.device) {
                    return Err("main_only".into());
                }
                let ids = if clear { media_ids(db, me).map_err(e)? } else { drop };
                drop_media(app, db, me, &ids).map_err(e)?;
            }
            let mut out = json!({"used": media_used(db, me).map_err(e)?, "limit": app.media_limit});
            if list {
                out["ids"] = media_ids(db, me).map_err(e)?.into();
            }
            Ok(out)
        }
        Req::Report { id } => {
            if id.len() <= 64 {
                add_report(db, me, &id, now_ms()).map_err(e)?;
            }
            Ok(json!({}))
        }
        Req::Access { key } => {
            if key.len() > 64 || B64.decode(&key).map_or(true, |k| k.len() < 16) {
                return Err("bad key".into());
            }
            db.execute("UPDATE accounts SET access=? WHERE id=?", params![key, me]).map_err(e)?;
            Ok(json!({}))
        }
        Req::Backup { id: None } => {
            let id: Option<String> = db.query_row("SELECT backup FROM accounts WHERE id=?", [me], |r| r.get(0)).map_err(e)?;
            Ok(json!({ "id": id }))
        }
        Req::Backup { id: Some(id) } => {
            if !is_main(db, me, cx.device) {
                return Err("main_only".into());
            }
            // Backups turned off: the copy goes too.
            if id.is_empty() {
                let old: Option<String> = db.query_row("SELECT backup FROM accounts WHERE id=?", [me], |r| r.get(0)).map_err(e)?;
                db.execute("UPDATE accounts SET backup=NULL WHERE id=?", [me]).map_err(e)?;
                if let Some(old) = old.filter(|o| blob_id_ok(o)) {
                    let _ = std::fs::remove_file(app.blobs.join(old));
                }
                return Ok(json!({}));
            }
            // Only a backup upload this account reserved: never someone's attachment, which replacing
            // the backup later would delete.
            let ours = {
                let mut slots = app.backup_slots.lock().unwrap();
                let ok = slots.get(&id).is_some_and(|(owner, exp)| owner == me && *exp > Instant::now());
                if ok {
                    slots.remove(&id);
                }
                ok
            };
            if !ours || !blob_id_ok(&id) || !app.blobs.join(&id).is_file() {
                return Err("no such upload".into());
            }
            let old: Option<String> = db.query_row("SELECT backup FROM accounts WHERE id=?", [me], |r| r.get(0)).map_err(e)?;
            db.execute("UPDATE accounts SET backup=? WHERE id=?", params![id, me]).map_err(e)?;
            // The previous backup is replaced, not kept.
            if let Some(old) = old.filter(|o| *o != id && blob_id_ok(o)) {
                let _ = std::fs::remove_file(app.blobs.join(old));
            }
            Ok(json!({}))
        }
        Req::Push { kind, token } => {
            if token.is_empty() {
                db.execute("DELETE FROM push_tokens WHERE account=? AND device=?", params![me, cx.device]).map_err(e)?;
                return Ok(json!({}));
            }
            if !push::valid_token(&kind, &token) {
                return Err("bad token".into());
            }
            // A token belongs to one install: if it moved (a reinstall that kept it), the old row goes.
            db.execute("DELETE FROM push_tokens WHERE kind=? AND token=?", params![kind, token]).map_err(e)?;
            db.execute("INSERT OR REPLACE INTO push_tokens(account, device, kind, token) VALUES(?, ?, ?, ?)", params![me, cx.device, kind, token]).map_err(e)?;
            Ok(json!({}))
        }
        Req::Send { .. } | Req::Ice | Req::Cert | Req::LinkKem { .. } | Req::Provision { .. } | Req::Away { .. } => unreachable!("handled in handle()"),
    }
}

/// One row per reporter and reported account (a repeat just updates the time), and only a reporter's
/// newest `MAX_REPORTS`, so reporting over and over can't grow the database.
fn add_report(db: &Connection, reporter: &str, reported: &str, ts: i64) -> rusqlite::Result<()> {
    db.execute("DELETE FROM reports WHERE reporter=? AND reported=?", params![reporter, reported])?;
    db.execute("INSERT INTO reports(reporter, reported, ts) VALUES(?, ?, ?)", params![reporter, reported, ts])?;
    db.execute(
        "DELETE FROM reports WHERE reporter=?1 AND rowid NOT IN (SELECT rowid FROM reports WHERE reporter=?1 ORDER BY rowid DESC LIMIT ?2)",
        params![reporter, MAX_REPORTS],
    )?;
    Ok(())
}

/// Keep only a device's newest one-time prekeys, so uploading more again and again can't grow the database.
fn trim_prekeys(db: &Connection, account: &str, device: u32) -> rusqlite::Result<()> {
    for (table, keep) in [("prekeys", MAX_STORED_PREKEYS), ("kyber_prekeys", MAX_STORED_KYBER)] {
        db.execute(
            &format!("DELETE FROM {table} WHERE account=?1 AND device=?2 AND rowid NOT IN (SELECT rowid FROM {table} WHERE account=?1 AND device=?2 ORDER BY rowid DESC LIMIT ?3)"),
            params![account, device, keep],
        )?;
    }
    Ok(())
}

/// Devices approved but not yet set up (no keys uploaded).
fn pending_devices(db: &Connection, account: &str) -> Vec<u32> {
    let mut st = db.prepare_cached("SELECT id FROM devices WHERE account=? AND keys IS NULL").expect("query");
    st.query_map([account], |r| r.get(0)).and_then(|rows| rows.collect()).unwrap_or_default()
}

/// A device's prekey bundle, consuming one one-time EC and one one-time Kyber prekey if available.
/// A device's prekey bundle. Fetching one uses up a one-time prekey (EC and Kyber), so they're handed out
/// on a budget: each requester gets a few per device per day (`requester`; None for anonymous fetches,
/// which are already gated by the access key), and each device a few per hour overall. Past that the
/// bundle carries only the signed and last-resort keys, which still make a working session, so repeated
/// lookups can't drain a device that's offline.
fn bundle(app: &App, db: &Connection, id: &str, device: u32, requester: Option<&str>) -> Result<Value, String> {
    let e = |e: rusqlite::Error| e.to_string();
    let keys: String = db
        .query_row("SELECT keys FROM devices WHERE account=? AND id=? AND keys IS NOT NULL", params![id, device], |r| r.get(0))
        .optional()
        .map_err(e)?
        .ok_or("not_found")?;
    let mut bundle: Value = serde_json::from_str(&keys).map_err(|x| x.to_string())?;
    let one_time = requester.is_none_or(|r| app.limits.allow(&format!("otpk-pair:{r}:{id}.{device}"), 3.0 / 86_400.0, 3.0)) && app.limits.allow(&format!("otpk:{id}.{device}"), 20.0 / 3600.0, 20.0);
    if !one_time {
        return Ok(bundle);
    }
    let pk: Option<(u32, String)> = db
        .query_row(
            "DELETE FROM prekeys WHERE rowid = (SELECT rowid FROM prekeys WHERE account=? AND device=? LIMIT 1) RETURNING id, key",
            params![id, device],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(e)?;
    if let Some((pid, key)) = pk {
        bundle["pk"] = json!({"id": pid, "pub": key});
    }
    // Prefer a one-time post-quantum prekey; fall back to the signed last-resort one.
    let kpk: Option<(u32, String, String)> = db
        .query_row(
            "DELETE FROM kyber_prekeys WHERE rowid = (SELECT rowid FROM kyber_prekeys WHERE account=? AND device=? LIMIT 1) RETURNING id, key, sig",
            params![id, device],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(e)?;
    if let Some((kid, key, sig)) = kpk {
        bundle["kpk"] = json!({"id": kid, "pub": key, "sig": sig});
    }
    let left: i64 = db.query_row("SELECT count(*) FROM prekeys WHERE account=? AND device=?", params![id, device], |r| r.get(0)).map_err(e)?;
    let kleft: i64 = db.query_row("SELECT count(*) FROM kyber_prekeys WHERE account=? AND device=?", params![id, device], |r| r.get(0)).map_err(e)?;
    if left < 20 || kleft < 10 {
        push(app, id, device, json!({"t": "prekeys", "count": left, "kyber": kleft}));
    }
    Ok(bundle)
}

/// Can `from` ("" for sealed) add `msgs` to `to`'s offline queue? It's capped by count and by bytes
/// (stored UTF-8 bytes, not characters), and split so nobody can fill it to lock everyone else out:
/// - sealed messages (contacts holding the access key, who the server can't tell apart) get at most
///   three quarters, so a contact abusing the key can't block strangers' requests or the recipient's
///   own devices;
/// - identified senders other than the recipient get at most three quarters together, and a quarter
///   each, so a few strangers can't block the contacts who write sealed;
/// - the recipient's own devices (syncing) only count against the whole.
fn queue_admits(db: &Connection, to: &str, from: &str, msgs: &[DeviceMsg]) -> bool {
    let sql = "SELECT count(*), coalesce(sum(len), 0),
                      coalesce(sum(sender = ''), 0), coalesce(sum(CASE WHEN sender = '' THEN len END), 0),
                      coalesce(sum(sender NOT IN ('', ?1)), 0), coalesce(sum(CASE WHEN sender NOT IN ('', ?1) THEN len END), 0),
                      coalesce(sum(sender = ?2), 0), coalesce(sum(CASE WHEN sender = ?2 THEN len END), 0)
               FROM (SELECT sender, octet_length(body) AS len FROM messages WHERE recipient = ?1)";
    let Ok(u) = db.query_row(sql, [to, from], |r| (0..8).map(|i| r.get::<_, i64>(i)).collect::<rusqlite::Result<Vec<i64>>>()) else { return false };
    let (n, bytes) = (msgs.len() as i64, msgs.iter().map(|m| m.body.len() as i64).sum::<i64>());
    let fits = |used: i64, used_bytes: i64, share: i64| used + n <= MAX_QUEUED_PER_RECIPIENT * share / 4 && used_bytes + bytes <= MAX_QUEUED_BYTES * share / 4;
    fits(u[0], u[1], 4)
        && match from {
            "" => fits(u[2], u[3], 3),
            f if f == to => true,
            _ => fits(u[4], u[5], 3) && fits(u[6], u[7], 1),
        }
}

fn send_msg(app: &App, cx: &Ctx, to: &str, msgs: &[DeviceMsg], urgent: bool) -> Result<Value, String> {
    // At most one copy per device, checked before the database lock is taken.
    if msgs.len() > MAX_DEVICES as usize || msgs.iter().any(|m| m.body.len() > MAX_BODY) {
        return Err("too_large".into());
    }
    let me = cx.me;
    let ts = now_ms();
    let ids = {
        let db = app.db.lock().unwrap();
        let exists: bool = db
            .query_row("SELECT 1 FROM accounts WHERE id=?", [to], |_| Ok(true))
            .optional()
            .map_err(|e| e.to_string())?
            .is_some();
        if !exists {
            return Err("not_found".into());
        }
        if let Err(mismatch) = check_devices(&db, to, (to == me).then_some(cx.device), msgs) {
            return Ok(mismatch);
        }
        if !queue_admits(&db, to, me, msgs) {
            return Err("recipient_full".into());
        }
        let mut ids = vec![];
        for m in msgs {
            db.execute("INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES(?, ?, ?, ?, ?, ?)", params![to, m.device, me, cx.device, m.body, ts])
                .map_err(|e| e.to_string())?;
            ids.push(db.last_insert_rowid());
        }
        ids
    };
    for (m, id) in msgs.iter().zip(&ids) {
        push(app, to, m.device, json!({"t": "msg", "id": id, "from": me, "dev": cx.device, "body": m.body, "ts": ts}));
        if urgent {
            wake(app, to, m.device, false);
        }
    }
    Ok(json!({"ts": ts}))
}

fn push(app: &App, to: &str, device: u32, v: Value) {
    if let Some(c) = app.online.lock().unwrap().get(&format!("{to}.{device}")) {
        let _ = c.tx.send(v.to_string());
    }
}

/// A message or call for a device that isn't looking (offline, or a phone app in the background):
/// if it has push turned on, wake it. Senders mark what's urgent, so receipts and typing
/// don't buzz anyone; at most one push every 30 seconds per device (each replaces the last anyway).
/// Calls always ring (their own, looser limit), whatever messages were pushed just before.
fn wake(app: &App, to: &str, device: u32, call: bool) {
    let away = app.online.lock().unwrap().get(&format!("{to}.{device}")).is_none_or(|c| c.away);
    let allowed = if call { app.limits.allow(&format!("ring:{to}.{device}"), 1.0 / 10.0, 3.0) } else { app.limits.allow(&format!("wake:{to}.{device}"), 1.0 / 30.0, 2.0) };
    if away && allowed {
        let _ = app.wakes.send((to.to_owned(), device, call));
    }
}

async fn wake_loop(app: Shared, mut rx: mpsc::UnboundedReceiver<(String, u32, bool)>) {
    while let Some((account, device, call)) = rx.recv().await {
        let token = app.db.lock().unwrap().query_row("SELECT kind, token FROM push_tokens WHERE account=? AND device=?", params![account, device], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).optional().ok().flatten();
        let Some((kind, token)) = token else { continue };
        let app = app.clone();
        tokio::spawn(async move {
            if app.pusher.wake(&kind, &token, call).await.is_err() {
                let _ = app.db.lock().unwrap().execute("DELETE FROM push_tokens WHERE kind=? AND token=?", params![kind, token]);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_device_database_migrates_to_device_1() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE accounts(id TEXT PRIMARY KEY, username TEXT UNIQUE, keys TEXT NOT NULL, created INTEGER NOT NULL, access TEXT);
             CREATE TABLE prekeys(account TEXT NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY(account, id));
             CREATE TABLE kyber_prekeys(account TEXT NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, sig TEXT NOT NULL, PRIMARY KEY(account, id));
             CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL);
             CREATE TABLE devices(account TEXT NOT NULL, id INTEGER NOT NULL, keys TEXT, name TEXT, created INTEGER NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY(account, id));
             INSERT INTO accounts(id, keys, created) VALUES('alice', '{\"reg\":1}', 5);
             INSERT INTO prekeys VALUES('alice', 7, 'pk'); INSERT INTO kyber_prekeys VALUES('alice', 9, 'kk', 'sig');
             INSERT INTO messages(recipient, sender, body, ts) VALUES('alice', 'bob', 'hi', 6);",
        )
        .unwrap();
        migrate_devices(&db);
        migrate_devices(&db); // idempotent
        assert_eq!(active_devices(&db, "alice"), vec![1]);
        let keys: String = db.query_row("SELECT keys FROM devices WHERE account='alice' AND id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(keys, "{\"reg\":1}");
        let pk: (u32, u32) = db.query_row("SELECT device, id FROM prekeys", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(pk, (1, 7));
        let k: u32 = db.query_row("SELECT device FROM kyber_prekeys", [], |r| r.get(0)).unwrap();
        assert_eq!(k, 1);
        let m: (u32, u32) = db.query_row("SELECT device, sender_device FROM messages", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(m, (1, 1));

        // A send must name exactly the recipient's current devices.
        db.execute("INSERT INTO devices(account, id, keys, created, seen) VALUES('alice', 2, '{}', 0, 0), ('alice', 3, NULL, 0, 0)", []).unwrap();
        let msgs = |ds: &[u32]| ds.iter().map(|d| DeviceMsg { device: *d, body: String::new() }).collect::<Vec<_>>();
        assert!(check_devices(&db, "alice", None, &msgs(&[1, 2])).is_ok(), "device 3 hasn't set up keys yet");
        let err = check_devices(&db, "alice", None, &msgs(&[1, 4])).unwrap_err();
        assert_eq!((err["missing"].clone(), err["extra"].clone()), (json!([2]), json!([4])));
        assert!(check_devices(&db, "alice", None, &msgs(&[1, 2, 2])).is_err(), "duplicates");
        assert!(check_devices(&db, "alice", Some(2), &msgs(&[1])).is_ok(), "writing to yourself skips this device");
    }

    #[test]
    fn main_device_login_needs_the_main_key() {
        let good = |k: &str| k == "real";
        // An account with a recorded key: only a signature by it.
        assert_eq!(main_login(Some(Some("real")), None, good, false), Ok(None));
        assert_eq!(main_login(Some(Some("real")), Some("other"), |k| k == "other", false), Err("bad_auth"));
        // Signing up: must bring and sign with a main-device key.
        assert_eq!(main_login(None, Some("real"), good, false), Ok(None));
        assert_eq!(main_login(None, None, good, false), Err("bad_auth"));
        assert_eq!(main_login(None, Some("forged"), good, false), Err("bad_auth"));
        // A legacy account without one: refused, with or without a key, unless the server opts in.
        assert_eq!(main_login(Some(None), None, good, false), Err("bad_auth"));
        assert_eq!(main_login(Some(None), Some("real"), good, false), Err("bad_auth"));
        assert_eq!(main_login(Some(None), None, good, true), Err("bad_auth"));
        assert_eq!(main_login(Some(None), Some("real"), good, true), Ok(Some("real".into())));
    }

    #[test]
    fn dev_mode_accepts_only_local_hosts() {
        for h in ["localhost", "localhost:5173", "127.0.0.1:8787", "[::1]:8787", "[::1]"] {
            assert!(is_local_host(h), "{h}");
        }
        for h in ["getfog.org", "evil.example:8787", "localhost.evil.example", "127.0.0.1.nip.io", "[::2]:80", ""] {
            assert!(!is_local_host(h), "{h}");
        }
    }

    #[test]
    fn ip_keys_group_ipv6_by_64() {
        let k = |s: &str| ip_key(s.parse().unwrap());
        assert_eq!(k("2001:db8:1:2:aaaa::1"), k("2001:db8:1:2:bbbb::9"));
        assert_ne!(k("2001:db8:1:2::1"), k("2001:db8:1:3::1"));
        assert_eq!(k("::ffff:1.2.3.4"), "1.2.3.4");
        assert!(valid_id(&"a".repeat(43)) && !valid_id(&"a".repeat(44)) && !valid_id(&format!("{}/", "a".repeat(42))));
    }

    #[test]
    fn xeddsa_from_libsignal_verifies() {
        let acct = fog_core::Account::create(&fog_core::new_mnemonic(), 0.0).unwrap();
        let msg = auth_message("fog.example", "nonce");
        let sig = acct.sign(&msg).unwrap();
        assert!(verify(&acct.id(), &msg, &sig));
        assert!(!verify(&acct.id(), &auth_message("evil.example", "nonce"), &sig));
        let other = fog_core::Account::create(&fog_core::new_mnemonic(), 0.0).unwrap();
        assert!(!verify(&other.id(), &msg, &sig));
        assert!(!verify("garbage", &msg, &sig));
    }

    #[test]
    fn stun_binding() {
        let mut req = vec![0, 1, 0, 0];
        req.extend_from_slice(&STUN_COOKIE.to_be_bytes());
        req.extend_from_slice(&[7u8; 12]);
        let from: std::net::SocketAddr = "203.0.113.9:54321".parse().unwrap();
        let resp = stun_response(&req, from).unwrap();
        assert_eq!(&resp[0..2], &[1, 1]);
        assert_eq!(&resp[8..20], &[7u8; 12]);
        assert_eq!(&resp[20..22], &[0, 0x20]);
        let port = u16::from_be_bytes([resp[26], resp[27]]) ^ (STUN_COOKIE >> 16) as u16;
        let ip = u32::from_be_bytes(resp[28..32].try_into().unwrap()) ^ STUN_COOKIE;
        assert_eq!(port, 54321);
        assert_eq!(std::net::Ipv4Addr::from(ip).to_string(), "203.0.113.9");
        assert!(stun_response(&[0u8; 10], from).is_none());
    }

    #[test]
    fn turn_credentials_match_coturn() {
        // RFC 2104 HMAC-SHA1 test vector: key "key", message "The quick brown fox jumps over the lazy dog".
        assert_eq!(turn_credential("key", "The quick brown fox jumps over the lazy dog"), "3nybhbi3iqa8ino29wqQcBydtNk=");
    }

    #[test]
    fn pow_and_limits() {
        let n = "nonce";
        let c = (0u64..).find(|c| pow_ok(n, *c, 12)).unwrap();
        assert!(pow_ok(n, c, 12));
        assert!(!pow_ok("other", c, 12) || pow_ok("other", c, 12)); // different nonce: usually fails, never panics
        assert!(!(0u64..64).all(|c| pow_ok(n, c, 12)));
        let l = Limiter::default();
        assert!((0..5).all(|_| l.allow("k", 0.0, 5.0)));
        assert!(!l.allow("k", 0.0, 5.0));
        assert!(l.allow("other", 0.0, 5.0));
    }

    #[test]
    fn limiter_is_bounded() {
        let l = Limiter(Mutex::default(), 3);
        // Refilled buckets (fast rate) are dropped when room is needed; busy ones aren't.
        assert!(l.allow("busy", 0.0, 1.0));
        for k in ["a", "b"] {
            assert!(l.allow(k, 1e9, 1.0));
        }
        std::thread::sleep(Duration::from_millis(5));
        assert!(l.allow("new", 0.0, 1.0), "room made by dropping refilled buckets");
        assert!(!l.allow("busy", 0.0, 1.0), "still remembered: not refilled");
        // Full of buckets that don't refill: new keys are refused, existing ones keep working.
        assert!(l.allow("x", 0.0, 2.0));
        assert!(!l.allow("y", 0.0, 1.0), "past the cap");
        assert!(l.allow("x", 0.0, 2.0));
        l.prune();
        assert_eq!(l.0.lock().unwrap().len(), 3);
    }

    #[test]
    fn one_sender_gets_a_quarter_of_a_queue() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY, recipient TEXT, device INTEGER, sender TEXT, sender_device INTEGER, body TEXT, ts INTEGER);").unwrap();
        let add = |from: &str, n: i64| {
            let mut st = db.prepare("INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES('bob', 1, ?, 1, 'x', 0)").unwrap();
            (0..n).for_each(|_| drop(st.execute([from])));
        };
        let one = [DeviceMsg { device: 1, body: "x".into() }];
        let ok = |from: &str| queue_admits(&db, "bob", from, &one);
        let quarter = MAX_QUEUED_PER_RECIPIENT / 4;
        add("spammer", quarter);
        assert!(!ok("spammer"));
        assert!(ok("alice"), "others can still write");
        // Three strangers fill what identified senders may use: a fourth can't get in, but contacts
        // writing sealed, and the recipient's own devices, still can.
        add("spammer2", quarter);
        add("spammer3", quarter);
        assert!(!ok("alice"));
        assert!(ok(""), "sealed contacts keep their room");
        assert!(ok("bob"), "own devices keep theirs");
        // One contact abusing the sealed access key fills at most three quarters: requests and the
        // recipient's own devices still get through.
        db.execute("DELETE FROM messages", []).unwrap();
        add("", quarter * 3);
        assert!(!ok(""));
        assert!(ok("alice") && ok("bob"));
        // Own devices are limited only by the whole queue.
        add("bob", quarter);
        assert!(!ok("bob") && !ok("alice"));
    }

    #[test]
    fn queued_bytes_are_utf8_bytes() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY, recipient TEXT, device INTEGER, sender TEXT, sender_device INTEGER, body TEXT, ts INTEGER);").unwrap();
        // A quarter of the byte budget in four-byte characters: a quarter by bytes, a sixteenth by characters.
        let body = "\u{1F600}".repeat((MAX_QUEUED_BYTES / 16) as usize);
        db.execute("INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES('bob', 1, 'eve', 1, ?, 0)", [&body]).unwrap();
        assert!(!queue_admits(&db, "bob", "eve", &[DeviceMsg { device: 1, body: "x".into() }]), "the share counts bytes");
        // The message being sent counts too.
        let big = DeviceMsg { device: 1, body: "x".repeat(MAX_BODY) };
        db.execute("DELETE FROM messages", []).unwrap();
        let filler = "x".repeat((MAX_QUEUED_BYTES / 4) as usize - MAX_BODY + 1);
        db.execute("INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES('bob', 1, 'eve', 1, ?, 0)", [&filler]).unwrap();
        assert!(!queue_admits(&db, "bob", "eve", std::slice::from_ref(&big)));
        assert!(queue_admits(&db, "bob", "eve", &[DeviceMsg { device: 1, body: "x".repeat(MAX_BODY - 1) }]));
    }

    #[test]
    fn backlog_is_replayed_in_pages() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY, recipient TEXT, device INTEGER, sender TEXT, sender_device INTEGER, body TEXT, ts INTEGER);").unwrap();
        let body = "x".repeat(250 * 1024);
        for d in [1, 1, 2, 1, 1, 1, 1, 1] {
            db.execute("INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES('bob', ?, '', 0, ?, 0)", params![d, body]).unwrap();
        }
        let upto = 7;
        let (mut after, mut got, mut pages) = (0, vec![], 0);
        loop {
            let page = queue_page(&db, "bob", 1, after, upto).unwrap();
            let Some(last) = page.last() else { break };
            after = last["id"].as_i64().unwrap();
            assert!(page.len() <= 2, "one large body can cross the page limit");
            got.extend(page.iter().map(|m| m["id"].as_i64().unwrap()));
            pages += 1;
        }
        assert_eq!(got, vec![1, 2, 4, 5, 6, 7], "this device's, in order, up to the backlog at login");
        assert!(pages >= 2);
        assert_eq!(queue_page(&db, "bob", 1, 0, 0).unwrap().len(), 0);
    }

    #[test]
    fn sockets_are_capped_per_network_and_in_all() {
        let mut c = HashMap::new();
        assert!(slot_take(&mut c, "a", 2, 3) && slot_take(&mut c, "a", 2, 3));
        assert!(!slot_take(&mut c, "a", 2, 3), "per network");
        assert!(slot_take(&mut c, "b", 2, 3));
        assert!(!slot_take(&mut c, "c", 2, 3), "in all");
        slot_release(&mut c, "a");
        assert!(slot_take(&mut c, "c", 2, 3));
        for k in ["a", "b", "c"] {
            slot_release(&mut c, k);
        }
        assert!(c.is_empty(), "closed sockets leave nothing behind");
    }

    #[test]
    fn stored_prekeys_and_reports_are_bounded() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE prekeys(account TEXT NOT NULL, device INTEGER NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY(account, device, id));
             CREATE TABLE kyber_prekeys(account TEXT NOT NULL, device INTEGER NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, sig TEXT NOT NULL, PRIMARY KEY(account, device, id));
             CREATE TABLE reports(reporter TEXT NOT NULL, reported TEXT NOT NULL, ts INTEGER NOT NULL);",
        )
        .unwrap();
        for id in 0..MAX_STORED_PREKEYS + 50 {
            db.execute("INSERT INTO prekeys VALUES('a', 1, ?, 'k')", [id]).unwrap();
            db.execute("INSERT INTO kyber_prekeys VALUES('a', 1, ?, 'k', 's')", [id]).unwrap();
        }
        db.execute("INSERT INTO prekeys VALUES('a', 2, 1, 'k')", []).unwrap();
        trim_prekeys(&db, "a", 1).unwrap();
        let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM prekeys WHERE device=1"), MAX_STORED_PREKEYS);
        assert_eq!(count("SELECT count(*) FROM kyber_prekeys"), MAX_STORED_KYBER);
        assert_eq!(count("SELECT min(id) FROM prekeys WHERE device=1"), 50, "the newest stay");
        assert_eq!(count("SELECT count(*) FROM prekeys WHERE device=2"), 1, "other devices untouched");

        for _ in 0..3 {
            add_report(&db, "r", "x", 1).unwrap();
        }
        assert_eq!(count("SELECT count(*) FROM reports"), 1, "repeats don't add rows");
        for i in 0..MAX_REPORTS + 5 {
            add_report(&db, "r", &format!("t{i}"), 2).unwrap();
        }
        add_report(&db, "other", "x", 3).unwrap();
        assert_eq!(count("SELECT count(*) FROM reports WHERE reporter='r'"), MAX_REPORTS);
        assert_eq!(count("SELECT count(*) FROM reports WHERE reporter='other'"), 1);
    }

    #[test]
    fn usernames() {
        assert!(valid_username("alice_99"));
        assert!(!valid_username("al"));
        assert!(!valid_username("9lives"));
        assert!(!valid_username("Alice"));
        assert!(!valid_username("a-b-c"));
    }

    #[test]
    fn outbound_tls_offers_the_post_quantum_hybrid_first() {
        let groups = rustls::crypto::aws_lc_rs::default_provider().kx_groups;
        assert_eq!(groups[0].name(), rustls::NamedGroup::X25519MLKEM768);
    }

    /// An App over an in-memory database with the production schema (as migrated).
    fn test_app() -> App {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE accounts(id TEXT PRIMARY KEY, username TEXT UNIQUE, keys TEXT NOT NULL, created INTEGER NOT NULL, access TEXT, backup TEXT);
             CREATE TABLE prekeys(account TEXT NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY(account, id));
             CREATE TABLE kyber_prekeys(account TEXT NOT NULL, id INTEGER NOT NULL, key TEXT NOT NULL, sig TEXT NOT NULL, PRIMARY KEY(account, id));
             CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL);
             CREATE TABLE devices(account TEXT NOT NULL, id INTEGER NOT NULL, keys TEXT, name TEXT, created INTEGER NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY(account, id));
             CREATE TABLE push_tokens(account TEXT NOT NULL, device INTEGER NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY(account, device));
             CREATE TABLE media_backup(blob TEXT PRIMARY KEY, account TEXT NOT NULL, size INTEGER NOT NULL);
             CREATE TABLE reports(reporter TEXT NOT NULL, reported TEXT NOT NULL, ts INTEGER NOT NULL);",
        )
        .unwrap();
        migrate_devices(&db);
        db.execute_batch("CREATE TABLE server_keys(name TEXT PRIMARY KEY, value BLOB NOT NULL)").unwrap();
        let directory = directory::Directory::open(&db).unwrap();
        let (wakes, _) = mpsc::unbounded_channel();
        App {
            db: Mutex::new(db),
            online: Mutex::default(),
            conns: Mutex::default(),
            links: Mutex::default(),
            channels: Mutex::default(),
            blobs: std::env::temp_dir(),
            uploads: Mutex::default(),
            backup_slots: Mutex::default(),
            media_limit: 200_000,
            ice_host: None,
            turn_secret: None,
            limits: Limiter::default(),
            pow_bits: 0,
            trust_proxy: false,
            host: None,
            signup_burst: 10.0,
            trust_root: vec![],
            server_cert: vec![],
            server_key: vec![],
            directory,
            pusher: push::Pusher::from_env(&push::new_web_key()),
            wakes,
        }
    }

    fn go_online(app: &App, key: &str) -> (mpsc::UnboundedSender<String>, mpsc::UnboundedReceiver<String>, tokio_util::sync::CancellationToken) {
        let (tx, rx) = mpsc::unbounded_channel();
        let end = tokio_util::sync::CancellationToken::new();
        app.online.lock().unwrap().insert(key.into(), Online { tx: tx.clone(), end: end.clone(), away: false });
        (tx, rx, end)
    }

    #[test]
    fn replay_acknowledges_only_the_supplied_ids_on_this_device() {
        let app = test_app();
        let db = app.db.lock().unwrap();
        let cx = Ctx {
            me: "alice",
            device: 2,
            main: None,
            phrase: false,
            host: "localhost",
            nonce: "",
            ip: "127.0.0.1".parse().unwrap(),
        };
        for (to, device) in [("alice", 1), ("bob", 2)] {
            db.execute(
                "INSERT INTO messages(recipient,device,sender,body,ts) VALUES(?,?,'','other',0)",
                params![to, device],
            )
            .unwrap();
        }
        for _ in 0..=SYNC_PAGE {
            db.execute("INSERT INTO messages(recipient,device,sender,body,ts) VALUES('alice',2,'','queued',0)", []).unwrap();
        }
        let page = queue_page(&db, "alice", 2, 0, 1000).unwrap();
        assert_eq!(page.len(), SYNC_PAGE);
        assert_eq!(page[0]["id"], 3);
        let ack = |ids| rpc_db(&db, &app, &cx, Req::AckBatch { ids });
        assert!(ack(vec![]).is_err());
        assert!(ack(vec![3; SYNC_PAGE + 1]).is_err());
        assert!(ack(vec![4, 0]).is_err());
        assert_eq!(ack(vec![1, 2, 3, 5]).unwrap()["acked"], 5);
        assert!(ack(vec![3, 5]).is_ok());
        let remaining: Vec<i64> = db
            .prepare("SELECT id FROM messages WHERE id <= 6 ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(remaining, [1, 2, 4, 6]);
    }

    #[test]
    fn media_backup_has_a_limit_and_outlives_the_sweep_until_its_dropped() {
        let app = test_app();
        {
            let db = app.db.lock().unwrap();
            for who in ["alice", "bob"] {
                db.execute("INSERT INTO accounts(id, keys, created, main) VALUES(?, '{}', 0, 'k')", [who]).unwrap();
            }
        }
        let cx = |me: &'static str, device| Ctx { me, device, main: None, phrase: false, host: "localhost", nonce: "", ip: "127.0.0.1".parse().unwrap() };
        let call = |me, device, req| rpc_db(&app.db.lock().unwrap(), &app, &cx(me, device), req);
        let keep = |me, device, size| call(me, device, Req::Upload { size, backup: false, keep: true }).map(|v| v["id"].as_str().unwrap().to_owned());
        let media = |me, device, drop: &[&String], clear| call(me, device, Req::Media { drop: drop.iter().map(|s| s.to_string()).collect(), clear, list: true });

        assert_eq!(keep("alice", 2, 10).unwrap_err(), "main_only");
        let a = keep("alice", 1, 100_000).unwrap();
        let tiny = keep("alice", 1, 10).unwrap(); // charged MIN_KEPT
        assert_eq!(keep("alice", 1, 40_000).unwrap_err(), "backup_full");
        let b = keep("bob", 1, 100_000).unwrap();
        for id in [&a, &b] {
            std::fs::write(app.blobs.join(id), "x").unwrap();
            app.uploads.lock().unwrap().remove(id);
        }

        // Still uploading: it counts. Never finished: it's forgotten.
        assert!(kept_blobs(&app).unwrap().contains(&tiny));
        app.uploads.lock().unwrap().remove(&tiny);
        let kept = kept_blobs(&app).unwrap();
        assert!(kept.contains(&a) && kept.contains(&b) && !kept.contains(&tiny));
        assert_eq!(media("alice", 1, &[], false).unwrap()["used"], 100_000);

        // Nobody else's files, and only from the main device.
        assert_eq!(media("alice", 2, &[&a], false).unwrap_err(), "main_only");
        media("alice", 1, &[&b, &"../x".to_string()], false).unwrap();
        assert!(app.blobs.join(&b).is_file());
        assert_eq!(media("alice", 1, &[&a], false).unwrap()["ids"], json!([]));
        assert!(!app.blobs.join(&a).exists());
        delete_account(&app, &app.db.lock().unwrap(), "bob", 1).unwrap();
        assert!(!app.blobs.join(&b).exists() && kept_blobs(&app).unwrap().is_empty());
    }

    #[test]
    fn another_device_can_become_the_main_one() {
        use fog_core::Account;
        let app = test_app();
        let mut browser = Account::create(&fog_core::new_mnemonic(), 0.0).unwrap();
        let identity = browser.link_identity().unwrap();
        let [mut phone, mut laptop] = [2, 3].map(|d| Account::create_linked(&identity, d, 0.0).unwrap());
        let me = browser.id();
        {
            let db = app.db.lock().unwrap();
            db.execute("INSERT INTO accounts(id, keys, created, main, next_device) VALUES(?, '{}', 0, ?, 4)", params![me, browser.main_public().unwrap()]).unwrap();
            db.execute("INSERT INTO devices(account, id, keys, created, seen) VALUES(?, 1, '{}', 0, 0)", [&me]).unwrap();
            for a in [&phone, &laptop] {
                db.execute("INSERT INTO devices(account, id, keys, created, seen, key) VALUES(?, ?, '{}', 0, 0, ?)", params![me, a.device(), a.device_public().unwrap()]).unwrap();
            }
        }
        // Sign in as the app does. Ok(phrase): whether the login proved the recovery phrase.
        let login = |a: &Account| {
            let mut auth = json!({"id": me, "device": a.device(), "sig": ""});
            if a.is_main() && a.device() == 1 {
                auth["main"] = a.main_public().unwrap().into();
                auth["msig"] = B64.encode(a.main_sign(b"c").unwrap()).into();
            } else {
                auth["dkey"] = a.device_public().unwrap().into();
                auth["dsig"] = B64.encode(a.device_sign(b"c").unwrap()).into();
            }
            authorize(&app, &me, &serde_json::from_value(auth).unwrap(), b"c")
        };
        let call = |a: &Account, mut req: Value| {
            req["rid"] = 1.into();
            app.limits.0.lock().unwrap().clear();
            let main = a.is_main().then(|| a.main_public().unwrap());
            let cx = Ctx { me: &me, device: a.device(), main: main.as_deref(), phrase: login(a)?, host: "h", nonce: "n", ip: "127.0.0.1".parse().unwrap() };
            match handle(&app, &cx, &req.to_string()) {
                v if v["error"].is_string() => Err(["not_allowed", "main_only", "unlinked"].into_iter().find(|e| v["error"] == *e).unwrap_or_else(|| panic!("{v}"))),
                v => Ok(v),
            }
        };
        let take = |a: &Account, signer: &Account, nonce: &str, device: u32| {
            let sig = signer.main_sign(format!("fog-main-v1|h|{nonce}|{device}").as_bytes()).unwrap();
            call(a, json!({"t": "make_main", "sig": B64.encode(sig)}))
        };
        let main = || main_device(&app.db.lock().unwrap(), &me);
        let refused = |r: Result<Value, &str>, why: &str| assert_eq!(r.unwrap_err(), why);

        // Being linked isn't enough, nor is a signature by another phrase, for another login or for another device.
        let other = Account::create(&fog_core::new_mnemonic(), 0.0).unwrap();
        refused(call(&phone, json!({"t": "make_main", "sig": B64.encode(phone.sign(b"fog-main-v1|h|n|2").unwrap())})), "not_allowed");
        refused(take(&phone, &other, "n", 2), "not_allowed");
        refused(take(&phone, &browser, "old", 2), "not_allowed");
        refused(take(&laptop, &browser, "n", 2), "not_allowed");
        refused(call(&phone, json!({"t": "link_begin"})), "main_only");
        refused(call(&browser, json!({"t": "device_key", "key": phone.device_public().unwrap()})), "not_allowed");
        assert_eq!(main(), 1);

        // With the phrase, the phone takes over: it manages devices now, and the browser can't.
        phone.add_phrase(&browser.phrase()).unwrap();
        take(&phone, &phone, "n", 2).unwrap();
        assert_eq!(main(), 2);
        assert_eq!(call(&laptop, json!({"t": "devices"})).unwrap()["main"], 2);
        call(&phone, json!({"t": "link_begin"})).unwrap();
        refused(call(&browser, json!({"t": "link_begin"})), "main_only");
        refused(call(&browser, json!({"t": "username", "name": "someone"})), "main_only");
        refused(call(&browser, json!({"t": "unlink", "device": 2})), "not_allowed");
        refused(call(&browser, json!({"t": "unlink", "device": 3})), "not_allowed");

        // The browser swaps the phrase for a login key of its own, and stays linked.
        let key = browser.login_key().unwrap();
        call(&browser, json!({"t": "device_key", "key": key})).unwrap();
        browser.drop_phrase().unwrap();
        assert_eq!(login(&browser), Ok(false));
        call(&browser, json!({"t": "devices"})).unwrap();
        refused(call(&browser, json!({"t": "delete_account"})), "main_only");
        // Without the phrase, uploading keys as a new install doesn't make it the main device or sign anyone out.
        let keys: Value = serde_json::from_str(&browser.keys(1, 1).unwrap()).unwrap();
        call(&browser, json!({"t": "keys", "keys": keys, "replace": true})).unwrap();
        assert_eq!((main(), active_devices(&app.db.lock().unwrap(), &me)), (2, vec![1, 2, 3]));

        // The new main device can unlink it like any other. It can't sign in after that, and an install
        // that still had the phrase (it was offline for all this) can't put itself back or send.
        call(&phone, json!({"t": "unlink", "device": 1})).unwrap();
        assert_eq!(login(&browser), Err("unlinked"));
        browser.add_phrase(&phone.phrase()).unwrap();
        let keys: Value = serde_json::from_str(&browser.keys(1, 1).unwrap()).unwrap();
        refused(call(&browser, json!({"t": "keys", "keys": keys})), "unlinked");
        refused(call(&browser, json!({"t": "send", "to": other.id(), "msgs": []})), "unlinked");
        assert_eq!(call(&browser, json!({"t": "devices"})).unwrap()["devices"].as_array().unwrap().len(), 2);

        // Restoring from the phrase still works, and still signs out everything else.
        let mut restored = Account::create(&phone.phrase(), 0.0).unwrap();
        let keys: Value = serde_json::from_str(&restored.keys(1, 1).unwrap()).unwrap();
        call(&restored, json!({"t": "keys", "keys": keys, "replace": true})).unwrap();
        assert_eq!((main(), active_devices(&app.db.lock().unwrap(), &me)), (1, vec![1]));
        assert_eq!(login(&phone), Err("unlinked"));
        laptop.add_phrase(&restored.phrase()).unwrap();
        refused(take(&laptop, &laptop, "n", 3), "unlinked");

        // The phrase deletes the account whichever device is the main one.
        app.db.lock().unwrap().execute("UPDATE accounts SET main_device=9", []).unwrap();
        call(&restored, json!({"t": "delete_account"})).unwrap();
        assert!(!is_registered(&app, &me));
    }

    #[test]
    fn unlinking_a_device_cuts_it_off_at_once() {
        let app = Arc::new(test_app());
        {
            let db = app.db.lock().unwrap();
            db.execute_batch(
                "INSERT INTO accounts(id, keys, created, main, next_device) VALUES('alice', '{}', 0, 'mainkey', 3);
                 INSERT INTO devices(account, id, keys, created, seen) VALUES('alice', 1, '{}', 0, 0);
                 INSERT INTO devices(account, id, keys, created, seen, key) VALUES('alice', 2, '{}', 0, 0, 'dkey');
                 INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES('alice', 2, 'bob', 1, 'queued', 0), ('alice', 1, 'bob', 1, 'kept', 0);
                 INSERT INTO push_tokens VALUES('alice', 2, 'fcm', 'tok');",
            )
            .unwrap();
        }
        let (_tx, mut rx, end) = go_online(&app, "alice.2");
        let (_tx1, _rx1, end1) = go_online(&app, "alice.1");
        assert!(device_exists(&app, "alice", 2));
        remove_device(&app, &app.db.lock().unwrap(), "alice", 2).unwrap();
        // Its connection is told to end, and nothing more is put in its outbox (the "unlinked" notice
        // comes from the connection itself, after it drops whatever was still waiting).
        assert!(end.is_cancelled());
        assert!(rx.try_recv().is_err());
        assert!(!app.online.lock().unwrap().contains_key("alice.2"));
        // Every later request fails, and its queue and push token are gone; the main device is untouched.
        assert!(!device_exists(&app, "alice", 2));
        let db = app.db.lock().unwrap();
        let left: Vec<String> = db.prepare("SELECT body FROM messages").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(left, vec!["kept".to_string()]);
        assert_eq!(db.query_row("SELECT count(*) FROM push_tokens", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert!(!end1.is_cancelled());
    }

    #[test]
    fn deleting_an_account_leaves_nothing_of_it() {
        let app = Arc::new(test_app());
        let bk = format!("{:032x}", rand::random::<u128>());
        std::fs::write(app.blobs.join(&bk), b"x").unwrap();
        {
            let db = app.db.lock().unwrap();
            db.execute_batch(&format!(
                "INSERT INTO accounts(id, keys, created, main, next_device, username, backup) VALUES('alice', '{{}}', 0, 'mainkey', 3, 'alice', '{bk}'), ('bob', '{{}}', 0, 'k', 2, 'bob', NULL);
                 INSERT INTO devices(account, id, keys, created, seen) VALUES('alice', 1, '{{}}', 0, 0), ('bob', 1, '{{}}', 0, 0);
                 INSERT INTO devices(account, id, keys, created, seen, key) VALUES('alice', 2, '{{}}', 0, 0, 'dkey');
                 INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES('alice', 1, 'bob', 1, 'a', 0), ('alice', 2, 'bob', 1, 'b', 0), ('bob', 1, '', 0, 'kept', 0);
                 INSERT INTO push_tokens VALUES('alice', 1, 'fcm', 't1'), ('alice', 2, 'fcm', 't2'), ('bob', 1, 'fcm', 't3');
                 INSERT INTO reports VALUES('alice', 'bob', 0), ('bob', 'alice', 0);"
            ))
            .unwrap();
        }
        let (_tx, _rx, linked) = go_online(&app, "alice.2");
        let (_tx1, _rx1, here) = go_online(&app, "alice.1");
        delete_account(&app, &app.db.lock().unwrap(), "alice", 1).unwrap();
        assert!(linked.is_cancelled(), "linked devices are cut off");
        assert!(!here.is_cancelled(), "the calling device gets its reply");
        assert!(!app.blobs.join(&bk).exists(), "the backup goes");
        let db = app.db.lock().unwrap();
        let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT count(*) FROM accounts"), 1);
        assert_eq!(count("SELECT count(*) FROM devices WHERE account='alice'"), 0);
        assert_eq!(count("SELECT count(*) FROM messages"), 1);
        assert_eq!(count("SELECT count(*) FROM push_tokens"), 1);
        assert_eq!(count("SELECT count(*) FROM reports WHERE reporter='alice'"), 0);
        assert_eq!(count("SELECT count(*) FROM reports WHERE reported='alice'"), 1, "reports others filed stay");
    }

    #[test]
    fn a_connection_leaves_the_online_list_only_if_still_current() {
        let app = Arc::new(test_app());
        let (old, _rx, _) = go_online(&app, "alice.1");
        drop(Leave { app: app.clone(), key: "alice.1".into(), tx: old.clone() });
        assert!(!app.online.lock().unwrap().contains_key("alice.1"), "an ended connection leaves");
        let (old, _rx, _) = go_online(&app, "alice.1");
        let (_new, _rx2, _) = go_online(&app, "alice.1");
        drop(Leave { app: app.clone(), key: "alice.1".into(), tx: old });
        assert!(app.online.lock().unwrap().contains_key("alice.1"), "a replaced one doesn't take its successor along");
    }

    #[test]
    fn legacy_main_key_migration_only_for_never_linked_accounts() {
        let db = test_app().db.into_inner().unwrap();
        db.execute_batch(
            "INSERT INTO accounts(id, keys, created) VALUES('fresh', '{}', 0), ('linked', '{}', 0), ('was_linked', '{}', 0);
             INSERT INTO devices(account, id, keys, created, seen) VALUES('fresh', 1, '{}', 0, 0), ('linked', 1, '{}', 0, 0), ('linked', 2, NULL, 0, 0), ('was_linked', 1, '{}', 0, 0);
             UPDATE accounts SET next_device=3 WHERE id IN ('linked', 'was_linked');",
        )
        .unwrap();
        assert!(never_linked(&db, "fresh"));
        assert!(!never_linked(&db, "linked"), "has a linked device");
        assert!(!never_linked(&db, "was_linked"), "had one: it may still hold the identity key");
        assert!(!never_linked(&db, "nobody"));
    }
}
