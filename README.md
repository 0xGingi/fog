<p align="center">
  <img src="web/public/icon.svg" width="84" height="84" alt="Fog icon" />
</p>

<h1 align="center">Fog</h1>

<p align="center">
  <strong>End-to-end encrypted messaging with no phone number, email, or password.</strong><br />
  Your account is a cryptographic key derived from a 24-word recovery phrase.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/protocol-Signal%20PQXDH%20%2B%20SPQR-orange.svg" alt="Signal PQXDH + SPQR" />
  <img src="https://img.shields.io/badge/stack-Rust%20%C2%B7%20WASM%20%C2%B7%20React-black.svg" alt="Rust, WebAssembly, React" />
</p>

<p align="center">
  <a href="#features">Features</a> &middot;
  <a href="#security-model">Security Model</a> &middot;
  <a href="#architecture">Architecture</a> &middot;
  <a href="#local-development">Local Development</a> &middot;
  <a href="#self-hosting">Self-Hosting</a> &middot;
  <a href="#roadmap">Roadmap</a>
</p>

---

Fog is a self-hostable, end-to-end encrypted messenger built on Signal's Rust `libsignal` crate (compiled to WebAssembly for the browser, the apps and bots). The server is a minimal Rust relay that stores prekeys and queued ciphertext — it holds no user keys and never sees plaintext.

## Features

- **Identity without PII:** Accounts are generated locally from a 24-word BIP39 recovery phrase. Claim an optional `@username`, share QR codes or invite links, and restore your identity on a new device from your phrase.
- **Quiet catch-up** restores queued messages in batches when you reopen Fog. Unread counts and mentions update without replaying message sounds or notifications. Longer syncs show progress. You can keep using your chats while media downloads in the background.
- **Rich messaging:** Replies (swipe or menu), reactions, edit, delete for everyone, forward, multi-select, polls, pinned and starred messages, disappearing messages (timer starts on read), drafts, mark unread, mute, archive, chat folders (synced between your devices), scheduled messages and sending without a sound (right-click or hold Send), `@mentions`, in-chat and global search (on this device; accents ignored, all words matched, covers links and polls), message info, Saved Messages (local notes), a built-in Fog Guide chat for new accounts (scripted, on the device only), and inline text formatting.
- **Media & files:** Photos with an editor (crop, draw, text, blur a face), albums, view-once photos, video, round video messages, voice notes (with waveform and 1.5&times;/2&times; playback), audio, stickers of your own (animated GIF/WebP/APNG too) and sticker packs to share, a private saved-GIF collection (no GIF service involved), opt-in link previews, and any file type up to 2 GB (big ones upload in resumable chunks) with an inline plain-text/code viewer. **Settings → Storage** shows which chats take up the most space and clears their files.
- **Languages:** English, German, Spanish, French and Brazilian Portuguese, following your system or set in Settings. The translations were made by a language model and haven't been checked by native speakers yet; corrections are welcome in [`web/src/locales`](web/src/locales).
- **Voice & video calls:** End-to-end encrypted 1:1 and group calls (up to 8 people) with screen sharing (fitted, zoomable, tap to hide the controls). Calls are relayed through your own server's TURN by default, so the people you call never see your IP address; group calls always are. A call that loses its connection (Wi-Fi to mobile data, a tunnel) keeps trying to find a new path for 30 seconds before it ends. On phones, an incoming call rings even when the app is closed.
- **[Private groups](#private-groups)** support up to 100 members, invite links (with an end date, a limit or approval), a description, an admins-only mode, multiple admins, ownership transfer, signed membership updates and conflict warnings.
- **Encrypted profiles & privacy controls:** Display name and avatar are shared end-to-end encrypted only with people you message. You can give a contact a nickname and a note that only your devices know. Includes Message Requests for strangers, silent blocking, safety number verification (numbers + QR scan), and an optional App Lock (passcode and/or passkey).
- **Bots and AI agents:** Run any Fog account as a bot with [`fog-bot`](bot/README.md), which keeps the keys on your machine and gives your bot a local HTTP API (there's also a [skill](bot/skill/fog-bot/SKILL.md) that teaches AI agents to build on it). Bots get a badge, a `/` command menu (with choices and live suggestions), buttons, dropdowns, forms, cards, Markdown (tables, code, lists), replies that stream in as they're written, and messages only one group member sees. [Hermes Agent](https://github.com/NousResearch/hermes-agent) connects with the [hermes-fog](https://github.com/0xGingi/hermes-fog) plugin. The server can't tell a bot from a person.
- **Telegram bridge:** [`fog-telegram`](telegram/README.md) brings your Telegram chats into Fog through a fog-bot you run, so the Fog server sees nothing new. Each Telegram chat becomes a Fog chat, both ways: formatted text, media, replies, edits, deletes, reactions and read receipts, with recent history copied in. Telegram still keeps those chats on its servers, and every bridged chat says so.
- **Installable web app:** Progressive Web App (PWA) with light, dark and true-black (OLED) themes, accent colors, chat backgrounds (built-in, a color or your own photo, for all chats or just one), adjustable text size, notification sounds, keyboard and screen-reader accessibility, long-press touch menus, and paged rendering for long histories.

## Security Model

| Property | Implementation |
| --- | --- |
| **Account Identity** | BIP39 24-word phrase &rarr; HKDF-SHA256 &rarr; Curve25519 Signal identity key. Your account ID is the base64url-encoded 32-byte public key. |
| **No Key Swaps (No TOFU)** | Clients trust an identity only if it matches the peer's account ID verbatim — no "safety number changed" warnings to click through. The server could still lie about which ID a `@username` belongs to; that's what the username log below is for. Chat info also shows a safety number and a scannable safety code (Signal's fingerprint format); scanning or comparing it marks the contact **Verified**. |
| **Key Transparency** | The server publishes every claim and release of a `@username` in an append-only log, and every client keeps and checks a full copy (64 bytes per change). Fog shows a username only if the server's answer matches the log; otherwise the lookup is refused. Your devices watch your own username and warn you if the log ever gives it to another account, even briefly. Contacts compare log fingerprints inside their encrypted messages, so a server that shows some people a different log is noticed. Entries hide the name behind a verifiable random function ([RFC 9381](https://www.rfc-editor.org/rfc/rfc9381.html), [ristretto255](https://c2sp.org/vrf-r255)) and the account behind a commitment, so the log can't be searched for usernames. |
| **Message Encryption** | Signal Protocol directly from [`signalapp/libsignal`](https://github.com/signalapp/libsignal): **PQXDH** (X25519 + Kyber-1024) and the **Double Ratchet with SPQR**. One-time post-quantum prekeys are preferred before falling back to the last-resort key, and signed prekeys rotate weekly (old keys kept 30 days for in-flight messages). |
| **Authentication** | Challenge-response login using an XEdDSA signature over a server nonce bound to the connected host, preventing cross-server challenge relay. |
| **Multiple Devices** | Up to five devices per account: the **main device** (the one with your recovery phrase) plus linked browsers or desktop apps. Each device has its own device ID, prekeys and Signal sessions; senders encrypt a separate copy for every device, and the server rejects a send that doesn't cover exactly the recipient's current devices, so a stale device list gets corrected instead of a device being skipped. Every device's prekeys are signed by the account's identity key, so the server can't slip in a device of its own. Linking is a QR code: the main device first sends only a hello, both screens show a six-digit code, and only once you confirm they match does it send the identity key and your chat history to the new device, end-to-end encrypted (X25519 and Kyber-1024 together, then HKDF + AES-256-GCM; history as an encrypted blob), so a recording of the transfer stays shut to a future quantum computer too. The new device's Kyber key is too big for a QR code, so the server passes it on and the QR code carries its hash. A swapped QR code gets nothing but the hello. Linked devices never receive the recovery phrase. The main device proves a key derived from the phrase, so only it can link or unlink devices, and unlinking takes effect on the server immediately. **Any linked device can become the main one** (Settings → Devices): you type the phrase there, it signs the server's challenge with that key, and nothing secret is sent. It works with the old main device gone; if that one is still around, it swaps the phrase for a login key of its own when it next connects and stays linked. Nobody is signed out and no chats move. Restoring the phrase on a new device makes it the main device and signs out every linked one. |
| **Sealed Sender** | Once two accounts are contacts, messages, receipts, typing indicators, and reactions are sent to a login-free `/sealed` endpoint gated by an E2EE-shared access key, using short-lived sender certificates. The server stores no sender for sealed traffic. libsignal seals the sender's name with X25519 alone, so each sealed message is wrapped once more in AES-256-GCM under the recipient's *wrap key*: 32 bytes derived from their recovery phrase, never sent to the server, and shared with contacts inside Signal messages. Someone holding the server's stored messages can't unseal senders later with a quantum computer unless they also were one of the recipient's contacts. Devices on an older Fog get sealed messages without the wrap. First messages to strangers are unsealed (as in Signal). |
| **Metadata Padding** | Every message is padded to a multiple of 160 bytes before encryption, so the server can't tell a "k" from a sentence, or a receipt from a reaction, by size. |
| **Attachments** | Any file up to 2 GB, padded to ~5% size buckets (Signal's scheme) and encrypted client-side with a fresh **AES-256-GCM** key per file. Files over 32 MB are sealed in 4 MB chunks (the chunk index is the nonce, and an end-of-file flag is authenticated), so reordered, swapped or truncated chunks fail to decrypt, only one chunk is in memory at a time, and uploads resume where they stopped. Only ciphertext is uploaded; the blob ID and key travel inside the Signal message. The server deletes uploads after 45 days. A linked device that's missing an older file asks your other devices, and one that still has it uploads it again under a new key. Forwarding an older file, or sending it as a sticker or GIF, does the same. Non-inline MIME types are served as `application/octet-stream` so attached `.html` or `.svg` files cannot run script on the app origin. |
| **Groups** | Each device verifies signed snapshots of the name, photo, members and roles. The group ID identifies the founder. The outgoing owner signs each handoff, including the admin list it carries. Only the owner can sign later role changes. Larger groups use libsignal Sender Keys for broadcasts. Group IDs, rosters and key distributions stay inside the encryption. The relay still sees destinations, sizes and timing. |
| **Voice & Video Calls** | WebRTC DTLS-SRTP media encryption with SDP offers/answers (including DTLS fingerprints) carried inside the Signal session so the server cannot MITM keys. WebRTC's own key exchange isn't post-quantum, so on top of it every audio and video frame is sealed with AES-256-GCM under per-call keys that also travel inside the Signal session (PQXDH + SPQR); a call whose frames turn out not to be sealed is ended. Video is sent as VP8 so frames can be sealed. Calling someone on an older Fog falls back to DTLS-SRTP alone. Self-hosted STUN/TURN means no third-party STUN provider learns who is calling; **Relay all calls** (on by default) hides your IP from the people you call. Group calls are a mesh of the same encrypted connections, always relayed: a group can include people you've never met. Their signalling (ring, join, leave) travels as end-to-end encrypted group messages, so the server doesn't learn who's in a call. |
| **Chat Backup** | On the main device, once a day when something changed, the chat history (messages, contacts, groups, profile; attachments as their encrypted pointers) is gzipped and encrypted with **AES-256-GCM** under a key derived from the recovery phrase (HKDF-SHA256, `fog/backup/v1`), then uploaded like an attachment. The server keeps only the latest one and sees only its size. Restoring the account from the phrase on a new device downloads and decrypts it. Only an upload the account reserved as a backup can become one. Turning backups off deletes the server's copy. |
| **View-Once Photos** | The photo's key is removed from the recipient's devices, and its decrypted copy deleted, before the photo is shown, so it opens once on one device. It has no thumbnail, and it's kept out of forwarding, saving, both backups and the history copied to a new device. The sender keeps no copy either. This relies on the recipient's app: a screenshot, a camera or a modified client can still keep it. Older versions of Fog show a note to update instead of the photo. |
| **Photo Editor** | Edits happen on the device before the photo is encrypted, and only the finished picture is sent. Blur replaces the area with colors averaged over large blocks, so there's no detail left to restore. It can still give away outlines, colors and anything you didn't cover. |
| **Stars, Nicknames & Notes** | Sent only between your own devices, end-to-end encrypted, and included in your encrypted chat backup. Nobody else is told. |
| **Scheduled Messages** | They wait on the device they were written on, and the server doesn't know about them. If Fog isn't running or is offline when one is due, it's sent as soon as Fog is back. They aren't in backups or on your other devices. |
| **Media Backup** | Optional, off by default. The main device uploads a second copy of photos, voice messages, stickers and saved GIFs, which the server keeps until the app drops it, up to 1 GB per account (`FOG_MEDIA_BACKUP_MB`). Each copy has its own key and ID, so the server can't match it to a file that was sent; it does see how many copies an account has, their padded sizes and when they were made. The keys are in the encrypted chat backup. Disappearing photos, videos and other files are left out. When it's full, Fog says so and stops adding: nothing is pushed out to make room. |
| **Push Notifications** | Phone apps, and browsers that turn it on. When a message or call arrives while Fog is closed or in the background, the server sends a push through Apple (APNs) or Google (FCM) that says only "New message": no sender, chat or content, which still travel only over the encrypted connection once Fog opens. Senders mark which messages are worth a push (messages and incoming calls, not receipts or typing), so the server learns that one bit about sealed messages, as in Signal. Apple or Google learn that your device got something, and when. Turn notifications off in Settings and the token is deleted from the server. Incoming calls ring: on iPhone a time-sensitive "Incoming call" notification with a ringtone the app generates on the device; on Android a full-screen ringing screen over the lock screen. Answering always needs the phone unlocked first, so nothing of Fog shows on a locked phone. In a browser, *Settings → Notifications → When Fog is closed* (off by default) uses the push service of the browser's maker (Google, Mozilla, Apple or Microsoft) the same way: the push is empty, and the text is fixed in the app. Calls don't ring there. (CallKit isn't used: Fog's calls run in the web view, whose microphone iOS cuts while the phone is locked.) |
| **Bots** | A bot is an ordinary account: `fog-bot` runs the same client engine as the app, with the keys on the bot owner's machine, so bot chats are end-to-end encrypted like any other. Its badge, description and commands travel in its encrypted profile. Taps on its buttons and form answers are end-to-end encrypted messages to the bot alone, and the bot only receives taps on buttons it really sent. Its local API listens on 127.0.0.1 behind a token. The badge, commands, buttons and "to you" marks are what the sender's account says about itself: any account can set them, so they aren't a verified role or a delivery guarantee. Bot Markdown is drawn without HTML and with a nesting limit, form answers must match the form the bot sent (once), and taps only count on buttons the bot sent. |
| **Link Previews** | **Off by default** in Privacy settings. When enabled, fetched by the sender's Fog server with SSRF hardening (public IPs only, DNS-pinned resolution, re-checked redirects, 512 KB / 6 s limits) and embedded inside the encrypted message so recipients never contact the target site. |
| **App Lock (At Rest)** | Optional encryption of all local IndexedDB data (keys, chats, cached attachments) under a random AES-256-GCM data key wrapped by your passcode (**Argon2id**, 64 MiB / 3 passes) and/or a **WebAuthn PRF passkey** (HKDF-SHA256). Auto-lock reloads the page to clear all keys from memory. |
| **Web Hardening** | Strict Content Security Policy (as a header and in the page), reproducible builds you can check against the live site (see [Verifying the web app](#verifying-the-web-app)), a desktop app that ships the client instead of downloading it each visit, self-hosted fonts (zero third-party requests), single-tab key ownership via Web Locks, and atomic persistence of ratchet state before acknowledging messages. |
| **Abuse Limits** | Every request except signup needs a registered (proof-of-work) account; per-account limits plus per-network limits (IPv6 counted per /64) on lookups and prekey fetches; ten username changes a day; signup proof-of-work + per-IP signup burst cap, 10,000 queued messages / 256 MB per recipient, 2 GB/day upload quota, automatic expiry (30 days for undelivered messages, 45 days for encrypted blobs), Message Requests quarantine, blocking, and in-app reporting. |

> **What the server still sees:** Claimed `@username`s, the IP address you connect from (a sealed message still arrives from your IP — hiding that requires Tor, a VPN, or a mixnet), who sends unsealed first-contact messages to strangers, and rough timing and volume of traffic.
>
> **Limits we can't fully close:**
> - *Web delivery.* A web app is only as trustworthy as the server that serves it. A compromised server could ship modified JavaScript. Mitigations: the desktop app, and reproducible builds anyone can compare with the live site.
> - *Usernames.* The log makes a false `@username` visible; it can't prevent one. If the server gives your username away, you're warned the next time one of your devices is online, but someone who looked you up before that may already have written to the wrong account. Someone with no contacts besides that wrong account has nobody to compare logs with. Invite links and QR codes carry the account ID itself, so they don't depend on the server. For people who matter, compare safety numbers.
> - *Post-quantum coverage.* Message content, attachments, backups, device linking, call media and the connection to the server (TLS with X25519 + ML-KEM-768 only) are protected against someone recording traffic now and decrypting it with a quantum computer later. What still rests on Curve25519, as in Signal: every signature (identity keys, logins, group state), which a quantum computer could forge once one exists but can't use to read the past; and sealed sender against one of your own contacts, since every contact holds your wrap key.
> - *Linked devices hold the identity key.* As in Signal, so a stolen linked device can read what it already has and, if it also had the server's cooperation, could be re-added. Unlinking stops it receiving anything new; restoring your phrase on a new device signs out everything else.

## Private groups

Open **Group info** to see who manages the group. The limit of 100 includes the owner. In larger groups, **View all members** opens a searchable list. The ownership picker lists admins first and accepts a name or username. Group call controls appear for groups of two to eight people.

- **Group activity** shows membership, role, name, photo and timer changes recorded in your chat history. New members do not receive the earlier history.
- **Notifications** offers all messages, explicit @mentions only, or a mute that also silences mentions. A timed mute returns to the previous choice. Your settings sync privately to your linked devices. Calls are unchanged. The filter works after decryption. While the phone app is closed, generic push alerts can still appear because they contain no chat information.
- **Message info** shows the original recipients and their individual delivery and read receipts. Later invitations leave that list unchanged. For messages from older versions with no saved list, Fog shows only known receipts.
- **Waiting for connection** and **Changes syncing** appear inside the conversation. On reconnect, Fog retries queued changes and outstanding deliveries. A successful send to the relay counts as sent. A delivery receipt from the recipient counts as delivered. Retrying a partial send skips already successful recipients and members who have since left or rejoined.

**Managing a group**

- Owners can promote or demote admins and transfer ownership to another member. The previous owner stays as a regular member. Transfer ownership before leaving a group that still has other members. To bound the size of the signed history, a group supports up to 64 ownership transfers.
- Owners and admins can edit the name, photo or description, add members, remove regular members and rename threads. Only the owner can remove another admin. An admin can work while the owner is offline.
- **Only admins can write** makes a group read-only for everyone else; they can still react, vote and join calls. An admin signs the setting with the group, and every member's app enforces it by hiding what others write (the server can't tell who may write). Apps older than this feature don't know the setting: their users can still write and see each other's messages, but nobody who has updated sees them.
- Each device saves signed updates and departures for delivery to each account, even across restarts. Fog retries temporary failures. Deleted accounts and recipients outside a bot's allowlist are skipped. Open **Group info** to retry pending changes. A removal takes effect on each device when it learns of the change. People who leave keep their existing history. After leaving voluntarily, a fresh invitation asks them to accept again.
- Two offline edits can conflict. Fog warns about conflicting snapshots. For simultaneous edits under the same permissions it prefers an owner's edit, then uses the signed state fingerprint to break ties. Check the member list before resending an edit.

**Invite links**

- Admins can make links (and QR codes) in **Group info → Invite links**, each with an end date, a limit on how many people it lets in, and optional approval. Opening one asks the admin who made it: their own devices check the link, then sign a member list with the new person in it. One of them has to be online for that; until then the request waits on the server.
- The server never sees a link. It carries the admin's account ID, the random part of the group ID, a random secret and the group's name, all in the URL fragment. Whoever holds the link can read that name. A request to join reaches the admin like any first message to a stranger, so the server sees that much.
- A link stops working when it's turned off, or when the admin who made it stops being one. Someone an admin removed needs approval to come back, whatever link they use. Links are shared between that admin's devices only, not with other admins.

**Upgrading to 0.7.** Groups of up to 50 keep their original format until someone adds an admin or transfers ownership. Update all devices before using either feature or going past 50. Reducing group size later keeps the new format.

A 0.6 client may show a removal message when the old group closes. Keep the chat and update Fog. The new client recognizes the founder's signed upgrade notice and asks for the current group details over encrypted sessions. It verifies the signatures and membership before restoring access. Recovery needs an available participant with the current signed state. If you transfer ownership and leave, keep the chat until your successor updates. Your device can resend the original signed handoff to that successor. Fog holds pending messages for members it knows need to update and sends them after confirmation. Keep the sending device available until delivery finishes. A real removal or voluntary departure does not trigger recovery.

**Encryption.** Up to 50 members, Fog uses pairwise Signal sessions. For larger groups each sending device encrypts a broadcast once with a libsignal Sender Key. A device receives its starting key inside a pairwise session at the current message. After confirmation, each recipient device gets a separately sealed and wrapped copy. Private replies, calls, membership updates and oversized messages keep using pairwise sessions. Delivery still requires a copy for each device.

Sending chains rotate on group changes, observed departures or device removals, after 1,000 messages, or after seven days. Sender Key records stay on the device and are excluded from backups and linked history. A restored device needs a new distribution. An active sender can retry a missed message over the pairwise session if it still recognizes that device's delivery. This recovery covers up to 32 recent messages per sending chain for five minutes.

## Desktop App

The desktop app ([Tauri](https://tauri.app)) wraps the same client in a native window and talks to `https://getfog.org`. It loads only files bundled at build time, and the page can call exactly two native commands: show a notification, and set the unread count (shown next to the menu bar icon and on the Dock). No other Tauri APIs are granted. Closing the window keeps Fog running in the menu bar (system tray on Windows and Linux) so messages and calls keep arriving; quit from its menu.

**Download:** [latest release](https://github.com/0xGingi/fog/releases/latest) for macOS (Apple silicon), Windows (x64) and Linux (x64, arm64; AppImage, deb, rpm).

**Build it yourself:**

```sh
cd web && bun install && bun run core
bun run desktop                  # point it elsewhere: VITE_FOG_SERVER=https://example.com bun run desktop
```

**Another server.** The desktop and phone apps start with getfog.org. To use your own, tap *Server* on the welcome screen before you create, link or restore an account. It must be served over HTTPS, and on a phone it can't send notifications while Fog is closed unless you build the app yourself (Apple and Google tie push to the app's publisher). The apps' content security policy therefore allows connections to any HTTPS server; the web app's allows only its own.

On macOS the bundle includes camera/microphone usage descriptions and entitlements for calls. Passkey unlock isn't available inside the desktop webview yet; passcode lock works.

### Releasing

[`release.yml`](.github/workflows/release.yml) builds every platform when you push a version tag:

```sh
version=$(bun -p 'require("./web/src-tauri/tauri.conf.json").version') &&
  git tag "v$version" && git push origin "v$version"
```

The tag sets the app version. GitHub publishes the release as soon as the first installer is ready and adds the others as their builds finish. Installers have version-free names (`Fog-macOS-arm64.dmg`, `Fog-Windows-x64-setup.exe`, `Fog-Linux-x64.AppImage`, …), so the landing page's download buttons (`releases/latest/download/<file>`) always serve the newest release. Running the workflow by hand from the Actions tab builds everything as workflow artifacts without making a release.

The crypto core is compiled to WebAssembly once and shared by every platform build. [`ci.yml`](.github/workflows/ci.yml) runs the Rust tests, the web and desktop builds and the end-to-end protocol, group and call tests on every push and pull request. A release runs them first too, and builds nothing if they fail.

**macOS signing.** Without Apple credentials the app is ad-hoc signed: it runs, but macOS says it can't verify the developer on first open (right-click → Open, or `xattr -dr com.apple.quarantine /Applications/Fog.app`). To sign and notarize, add these repository secrets and the workflow uses them automatically:

| Secret | What it is |
| --- | --- |
| `APPLE_CERTIFICATE` | Developer ID Application certificate, exported as `.p12` and base64-encoded |
| `APPLE_CERTIFICATE_PASSWORD` | Password for that `.p12` |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Apple ID, an app-specific password, and your team ID, for notarization |

Windows builds are unsigned for now, so SmartScreen warns on first run until a code-signing certificate is added.

**Auto-updates.** The desktop app checks for a newer release at launch and every 6 hours, installs it in the background, and offers to restart. Updates are signed: each release publishes `latest.json` (from `uploadUpdaterJson`) and the app only installs files whose signature matches the public key in [`tauri.conf.json`](web/src-tauri/tauri.conf.json). Checking happens in the app's Rust layer, so the web page still has no native access. The private key lives in the `TAURI_SIGNING_PRIVATE_KEY` repository secret. **Keep a backup of it**: without it you can't ship updates to existing installs. Linux updates apply to the AppImage; `.deb`/`.rpm` installs update through a new download.

## Mobile Apps

The same client also builds for **Android** (an APK attached to every release as `Fog-Android.apk`) and **iOS** (uploaded to TestFlight; [join the public beta](https://testflight.apple.com/join/A5GN8ENf)), from [`web/src-tauri`](web/src-tauri) with Tauri 2. The phone apps use their own bundle ID, `org.getfog.app`. Android is also in a **Google Play closed beta**: join the [fog-testers group](https://groups.google.com/g/fog-testers) (anyone can), then [opt in on Google Play](https://play.google.com/apps/testing/org.getfog.app) with the same Google account and install Fog from the Play Store.

**Build locally:**

```sh
cd web && bun install && bun run core
bunx tauri android build --apk     # needs Java 17, the Android SDK and NDK (NDK_HOME)
bunx tauri ios build               # needs Xcode
```

**App icons.** Every icon comes from [`public/icon.svg`](web/public/icon.svg). After changing it, run [`web/icons.sh`](web/icons.sh) on a Mac to regenerate the web, desktop, menu bar, iPhone and Android sets, and copy its paths into Android's [`ic_fog_notification.xml`](web/src-tauri/plugin/android/src/main/res/drawable/ic_fog_notification.xml).

**Share to Fog.** On Android, Fog is in the share menu for text, links and files. On iPhone it takes files (photos, videos, documents) but not text or links, which would need a separate share extension. Shared files wait in the app's private storage until you pick a chat, then the copy is deleted. The web app isn't a share target on purpose: a browser delivers a share as a request to the site, so what you share could reach the server unencrypted.

**Notifications** come through Apple's and Google's push services when the server is configured for them (see [Push notifications](#push-notifications)). A push says only "New message"; open Fog to see what it is. Android needs Google Play services for push; without them Fog notifies only while it's open.

**Updates.** iPhones update through TestFlight, and the Google Play beta through Play. The Android APK checks the latest release at launch and offers to download and install a newer one; Android installs it only if it's signed with the same key as the installed app. The Play build (`FOG_PLAY=1`, the `.aab` in the release workflow's artifacts, uploaded to Play by hand) leaves that updater out, as Play requires.

**App lock** on phones: a PIN (6+ digits) or passcode, tied to the phone's Keychain / Keystore so a copied database can't be guessed elsewhere, plus optional Face ID, Touch ID or fingerprint unlock.

**Not there yet:** muted chats still get the generic "New message" push, since the server can't know which chat a message belongs to.

**Release secrets.** The release workflow builds the phone apps when these repository secrets exist:

| Secret | What it is |
| --- | --- |
| `FOG_ANDROID_KEYSTORE_B64`, `FOG_ANDROID_KEYSTORE_PASSWORD` | Android signing keystore (base64) and its password. **Keep a backup**: Android only installs updates signed with the same key. |
| `IOS_CERTIFICATE`, `IOS_CERTIFICATE_PASSWORD` | Apple Distribution certificate (`.p12`, base64) and its password |
| `IOS_MOBILE_PROVISION` | App Store provisioning profile for `org.getfog.app` (base64) |
| `APPSTORE_API_KEY_ID`, `APPSTORE_API_ISSUER_ID`, `APPSTORE_API_KEY` | App Store Connect API key (Key ID, Issuer ID, contents of the `.p8`), for uploading to TestFlight |
| `GOOGLE_SERVICES_JSON` | The Firebase project's `google-services.json` for `org.getfog.app` (Android push). Optional: without it the APK can't get pushes. |

### Push notifications

Browsers need no setup: the server makes its own Web Push key on first run and keeps it in the database. On an iPhone, a website can only get them once it's been added to the Home Screen.

The phone apps register a push token with the server; the server needs credentials to use them. Both are optional, and each platform works on its own.

- **Apple:** in the developer portal, Keys &rarr; **+** &rarr; *Apple Push Notifications service (APNs)*. Download the `.p8`, then set `FOG_APNS_KEY` (path to it), `FOG_APNS_KEY_ID` and `FOG_APNS_TEAM`. The App ID needs the Push Notifications capability.
- **Google:** create a Firebase project and add an Android app with package `org.getfog.app`. Its `google-services.json` goes in the `GOOGLE_SERVICES_JSON` secret (the app side). For the server, Project settings &rarr; Service accounts &rarr; *Generate new private key*, and point `FOG_FCM_ACCOUNT` at that file.

With Docker Compose, put the key files in `./push/` next to `compose.yaml` (it's mounted at `/push`) and set the variables in `.env`, e.g. `FOG_APNS_KEY=/push/AuthKey_XXXXXXXXXX.p8`.

## Architecture

```text
.
├── core/     Rust crypto core (fog-core) wrapping libsignal.
│             Compiles to WebAssembly for the web client and native Rust for bots/desktop/mobile.
├── server/   Rust relay (fog-server) built with axum + SQLite.
│             Handles WebSocket auth, prekey bundles, sealed delivery, encrypted blobs,
│             SSRF-hardened link previews, built-in dev STUN, and serving the web bundle.
├── bot/      fog-bot: runs an account as a bot with the client engine (Bun) and a local HTTP API.
├── telegram/ fog-telegram: bridges your Telegram account into Fog through a fog-bot (Bun + mtcute).
├── web/      React 19 + TypeScript + Vite + Tailwind CSS 4 client (managed with Bun).
│             index.html is the getfog.org landing page; app/index.html is the app.
│             src-tauri/ holds the desktop shell.
└── deploy/   Production Caddyfile (automatic HTTPS, no access logs) and coturn config.
```

### Device sync

Every device has its own encrypted delivery queue. A 0.7 client asks the relay for the number of queued items at login. The relay sends that snapshot in order, up to 64 items per page with at most four pages awaiting acknowledgement. Each page saves updated conversations and their decryption state together before acknowledging those exact items. If storage fills up, the client pauses and offers a retry. A reconnect resumes from the remaining queue.

The relay separates new arrivals from the login snapshot so live messages can still notify normally. Existing phone pushes while Fog is closed are unchanged. Older clients continue to receive individual frames. When talking to an older relay, a 0.7 client groups those frames locally and catches up quietly.

## Local Development

### Prerequisites

- **Rust** toolchain (`rustup`) with the WASM target:
  ```sh
  rustup target add wasm32-unknown-unknown
  cargo install wasm-bindgen-cli --version 0.2.132 --locked
  ```
- **Protocol Buffers compiler** (`protoc`), required to build `libsignal`:
  ```sh
  # macOS
  brew install protobuf
  # Debian / Ubuntu
  sudo apt install protobuf-compiler
  ```
- **[Bun](https://bun.sh/)** for the web client.

### Run locally

1. Install web dependencies and build the WASM crypto core:
   ```sh
   cd web && bun install && bun run core
   ```
2. Start the relay server (terminal 1 — listens on `127.0.0.1:8787` and STUN on `127.0.0.1:3478`):
   ```sh
   cargo run -p fog-server
   ```
3. Start the Vite dev server (terminal 2 — serves the landing page at `http://localhost:5173` and the app at `http://localhost:5173/app/`, and proxies `/ws`, `/blob`, and `/sealed`):
   ```sh
   cd web && bun run dev
   ```

To test chatting or calling yourself, open a second browser profile or a private/incognito window.

### Tests

```sh
# Rust unit tests: crypto roundtrips, spoofing/replay rejection, key rotation,
# sealed sender, Argon2id, safety QR codes, XEdDSA auth, STUN, TURN HMAC, PoW, rate limits
cargo test

# End-to-end protocol test against a running fog-server on 127.0.0.1:8787
(cd web && bun e2e.ts)

# Group and sync tests use disposable accounts and isolated loopback relays
cargo build --release -p fog-server
(cd web && bun run core && bun test groups.test.ts groupLinks.test.ts inbox.test.ts directory.test.ts && bun applock-check.ts && bun inbox.e2e.ts && bun groups.e2e.ts && bun groups.e2e.ts links)
```

## Self-Hosting

Everything runs from [`compose.yaml`](compose.yaml):

- **`fog`** — single Rust binary serving the API, WebSocket relay, and built web app.
- **`caddy`** — automatic HTTPS via Let's Encrypt with HSTS and **no access logs**.
- **`turn`** — `coturn` STUN/TURN relay for WebRTC calls (refuses relaying into private/loopback networks; short-lived HMAC credentials are minted per user by `fog-server`).

### Setup

1. **DNS:** Create `A`/`AAAA` records for `<your-domain>` and `www.<your-domain>` pointing to your host.
2. **Firewall:** Open the following ports:

   | Port | Protocol | Purpose |
   | --- | --- | --- |
   | `80` | TCP | HTTP / ACME challenge |
   | `443` | TCP + UDP | HTTPS + HTTP/3 |
   | `3478` | TCP + UDP | STUN / TURN |
   | `49160–49260` | UDP | TURN media relay ports |

3. **Configure environment:**
   ```sh
   cp .env.example .env
   ```
   Edit `.env`:
   ```env
   FOG_DOMAIN=example.com
   FOG_TURN_SECRET=<output of: openssl rand -hex 32>
   ```
   If your host sits behind 1:1 NAT (AWS, GCP, many VPS providers), uncomment and set `external-ip` in [`deploy/turnserver.conf`](deploy/turnserver.conf).

4. **Build & launch:**
   ```sh
   docker compose up -d --build
   ```
   *(The first build compiles `libsignal` from source and takes several minutes.)*

5. **Move the sealed-sender trust root offline:**
   On first startup, `fog-server` writes `trust-root.key` next to `fog.db` (inside the `fog-data` volume) and never stores that private key in SQLite. Copy `trust-root.key` to offline storage (password manager or hardware backup) and remove it from the server. You only need it if you ever rotate the server certificate:
   ```sh
   fog-server rotate-server-cert /path/to/trust-root.key
   ```

6. **Verify:** Visit `https://<your-domain>` (landing page; the app is at `/app/`), create two accounts in two browser profiles, and test messaging and calling between them.

**Upgrading from 0.7.** Update the server before the apps: newer apps only accept a `@username` that the server can prove from its username log, and an older server has none (account IDs, invite links and existing chats still work). The log is filled in from the existing usernames the first time the new server starts. From then on, `fog.db` must not go back in time: if you restore an old copy, everyone's app warns that the username log was rewritten until they choose to start over. After someone changes their main device, an old main device still on 0.7 keeps the recovery phrase until its app is updated.

Persistent data (SQLite database and encrypted attachment blobs) lives in the `fog-data` Docker volume. It contains no user keys and no plaintext.

### Backing up the server

Losing `fog.db` loses every account's registration, username and undelivered messages, and an old copy makes everyone's app warn that the username log was rewritten. So instead of a nightly dump, the optional `backup` service runs [Litestream](https://litestream.io), which copies each change to S3-compatible storage within about a second. In `.env`:

```env
COMPOSE_PROFILES=backup
FOG_BACKUP_URL="s3://my-bucket/fog?endpoint=https://s3.example.com&region=us-east-1"
FOG_BACKUP_KEY_ID=<access key>
FOG_BACKUP_SECRET=<secret key>
```

Run `docker compose up -d`, then check `docker compose logs backup` for errors.

**The copy isn't encrypted by Fog.** It holds what the database holds: usernames, account IDs, device names, push tokens, the server's sealed-sender signing key and undelivered ciphertext. Use a private bucket you control, and turn on the provider's encryption. Deleted data stays in the copy until its snapshots expire, which takes about a day or two with Litestream's defaults.

**To restore** onto a new host, set up `.env` as before, then:

```sh
docker compose run --rm --no-deps --user root --entrypoint sh backup -c 'litestream restore -integrity-check quick -o /data/fog.db "$FOG_BACKUP_URL" && chown -R 10001 /data'
docker compose up -d
```

It refuses to overwrite an existing `fog.db`, so move a damaged one away first, along with its `fog.db-wal`, `fog.db-shm` and `.fog.db-litestream`. Never run two servers against the same `FOG_BACKUP_URL`.

Litestream copies only the database. `/data/blobs` holds undelivered attachments and people's encrypted chat and media backups. Those files never change once written, so a regular `rsync` of that folder is enough. Without it, someone who has also lost their phone can't get their chats or photos back. Try a restore before you need one.

### Verifying the Web App

Build images are pinned to exact versions, so the web app builds byte-for-byte the same from the same commit. To check what a server is actually serving:

```sh
git checkout <deployed commit>
docker build -t fog . && docker create --name fogv fog
docker cp fogv:/srv/web ./my-build && docker rm fogv
bun web/verify.ts https://getfog.org ./my-build
```

Every file must match. `index.html` names each script by its content hash, so a full match means your browser runs exactly this code.

### Server Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `FOG_ADDR` | `127.0.0.1:8787` | Listen address (`0.0.0.0:8787` in Docker). |
| `FOG_DB` | `fog.db` | Path to the SQLite database file (`/data/fog.db` in Docker). |
| `FOG_BLOBS` | `blobs` | Directory for encrypted attachment blobs (`/data/blobs` in Docker). |
| `FOG_MEDIA_BACKUP_MB` | `1024` | How much each account may keep in its media backup, in megabytes. `0` turns media backups off; copies already made stay until their owner drops them. Plan disk space for it: unlike attachments, these don't expire. |
| `FOG_WEB` | *(unset)* | Directory containing the built web app to serve statically (`/srv/web` in Docker). |
| `FOG_STUN` | `127.0.0.1:3478` | Built-in STUN listener address, or `off` when using `coturn` in production. |
| `FOG_HOST` | *(required in production)* | Your domain. Logins are bound to it and WebSocket requests for any other Host are refused, so a malicious server can't relay a login challenge to yours. The server won't start without it when listening beyond localhost or serving the web app; without it (local development) only `localhost` / `127.0.0.1` / `[::1]` Host names are accepted. Set by `compose.yaml`. |
| `FOG_ICE_HOST` | *(request Host)* | Public hostname advertised for STUN/TURN ICE servers. |
| `FOG_TURN_SECRET` | *(unset)* | Shared HMAC secret matching `coturn`'s `--static-auth-secret`. |
| `FOG_TRUST_PROXY` | *(unset)* | Set to any non-empty value behind a reverse proxy (e.g. Caddy) to read client IPs from `X-Forwarded-For`. |
| `FOG_TLS_CURVES` | `x25519mlkem768` | Read by Caddy, not fog-server (`deploy/Caddyfile`): the TLS key exchanges accepted. The default is post-quantum only, which refuses iOS and macOS before 26, Chrome before 131, Firefox before 132 and old `curl`. Set `x25519mlkem768 x25519` to let classical clients in. |
| `FOG_POW_BITS` | `20` | Leading zero bits required for signup proof-of-work. |
| `FOG_SIGNUP_BURST` | `10` | New accounts allowed per IP in a burst (refills at 1/min). |
| `FOG_CORS_ORIGINS` | `tauri://localhost,http://tauri.localhost` | Comma-separated origins allowed to call `/blob` and `/sealed` cross-origin (the desktop app). |
| `FOG_APNS_KEY`, `FOG_APNS_KEY_ID`, `FOG_APNS_TEAM` | *(unset)* | iPhone push: path to the APNs `.p8` key, its Key ID, and your Apple team ID. See [Push notifications](#push-notifications). |
| `FOG_APNS_TOPIC` | `org.getfog.app` | The iOS app's bundle ID. |
| `FOG_FCM_ACCOUNT` | *(unset)* | Android push: path to the Firebase service account `.json`. |
| `FOG_LEGACY_MAIN_LOGIN` | *(unset)* | Set only if this server has accounts from before main-device keys that never signed in since (`SELECT count(*) FROM accounts WHERE main IS NULL`). It lets each of them record its key on its next sign-in; without it they're refused. Unset it once that count is 0. |

## Roadmap

Deliberate architectural shortcuts are marked `ponytail:` in the source code so they are easy to find and revisit.

*Not planned: GIF search from a catalog. Tenor's API is gone, and GIPHY and KLIPY require each device to contact them directly (no proxy), which would hand users' IPs and searches to an ad/tracking company. Fog has saved GIFs instead.*

**Deferred**
- Bot participation in group voice calls (listening and speaking)

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`), as required by linking `libsignal` in both the client core and the relay server.
