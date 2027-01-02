package org.getfog.plugin

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.IBinder
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.core.view.WindowCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import android.app.Notification
import android.app.PendingIntent
import android.media.AudioAttributes
import android.media.RingtoneManager
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import org.json.JSONObject
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.fragment.app.FragmentActivity
import java.io.File
import java.net.URL
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import kotlin.concurrent.thread

private const val RELEASES = "https://github.com/0xGingi/fog/releases/latest/download"
private const val DEVICE_KEY = "fog-applock-device"
private const val BIO_KEY = "fog-applock-bio"

@TauriPlugin
class FogPlugin(private val activity: Activity) : Plugin(activity) {
    private var web: WebView? = null
    /** Another app shared something with Fog, and the page hasn't asked for it yet. */
    private var share: Intent? = null
    private val shareDir get() = File(activity.cacheDir, "shared")

    override fun load(webView: WebView) {
        web = webView
        shareDir.deleteRecursively() // anything Fog was closed on before it was sent
        // Reopened from the recent apps: Android repeats the intent that first started Fog.
        if (activity.intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) keepShare(activity.intent)
        // Pushes arrive while Fog is closed, so the channel (heads-up, with sound) must exist up front.
        activity.getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel("messages", "Messages", NotificationManager.IMPORTANCE_HIGH))
        if (selfUpdates()) checkForUpdate()
    }

    /**
     * Only the GitHub APK updates itself. The Google Play build (FOG_PLAY=1) has the install permission
     * stripped from its manifest, since Play doesn't allow updates from anywhere else; that's the switch.
     */
    private fun selfUpdates() = try {
        activity.packageManager.getPackageInfo(activity.packageName, PackageManager.GET_PERMISSIONS)
            .requestedPermissions.orEmpty().contains(Manifest.permission.REQUEST_INSTALL_PACKAGES)
    } catch (_: Exception) {
        false
    }

    override fun onNewIntent(intent: Intent) {
        if (keepShare(intent)) web?.evaluateJavascript("window.dispatchEvent(new Event('fog-share'))", null)
    }

    private fun keepShare(intent: Intent): Boolean {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return false
        share = intent
        return true
    }

    /**
     * The share that's waiting, if any, with its files copied into our cache: the other app only lends
     * them to us for a while. The page asks once it's unlocked.
     */
    @Command
    fun shared(invoke: Invoke) {
        val intent = share ?: return invoke.resolve(JSObject())
        share = null
        thread {
            val uris = when (intent.action) {
                Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
                else -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty().filterNotNull()
            }.take(100)
            shareDir.deleteRecursively()
            shareDir.mkdirs()
            val files = JSArray()
            var failed = 0
            uris.forEachIndexed { i, uri ->
                try {
                    files.put(copyShared(uri, File(shareDir, "$i"), intent.type))
                } catch (e: Exception) {
                    Log.w("Fog", "shared file: ${e.message}")
                    failed++
                }
            }
            invoke.resolve(JSObject().apply {
                put("share", JSObject().apply {
                    put("text", intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString())
                    put("files", files)
                    put("failed", failed)
                })
            })
        }
    }

    private fun copyShared(uri: Uri, to: File, type: String?): JSObject {
        // Only what another app provides. A path, or one of our own files, would be an app tricking Fog
        // into sending its own database. (The authority may carry a user id: "0@org.getfog.app...".)
        val from = uri.authority?.substringAfterLast('@').orEmpty()
        if (uri.scheme != "content" || from.startsWith(activity.packageName)) throw SecurityException("not a shared file")
        val resolver = activity.contentResolver
        resolver.openInputStream(uri)!!.use { input -> to.outputStream().use { input.copyTo(it) } }
        val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
        return JSObject().apply {
            put("path", to.path)
            put("name", name ?: "file")
            put("mime", resolver.getType(uri) ?: type?.takeUnless { '*' in it } ?: "application/octet-stream")
        }
    }

    // Opening Fog clears its "New message" notifications.
    override fun onResume(activity: AppCompatActivity) {
        activity.getSystemService(NotificationManager::class.java).cancelAll()
    }

    /**
     * This install's push token (FCM). Asks for notification permission on Android 13+ the first time.
     * Firebase answers from its cache when it has a token, so this is quick after the first launch.
     * (Firebase's newer register() only works with installation-ID mode turned on in the manifest; it
     * failed with "API disabled", which is why Android installs had no push.)
     */
    @Command
    fun token(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        // Built without google-services.json: no push, Fog notifies only while it's open.
        if (FirebaseApp.getApps(activity).isEmpty()) return invoke.reject("push isn't set up in this build")
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { t -> invoke.resolve(JSObject().apply { put("token", t) }) }
            .addOnFailureListener { e ->
                Log.w("Fog", "no push token: ${e.message}")
                invoke.reject(e.message ?: "no push token")
            }
    }

    /**
     * A call started (`on`) or ended. While it lasts, a foreground service keeps Fog running with the
     * microphone (and camera, for video) when you switch apps or lock the phone: Android gives a
     * background app a silent microphone otherwise, so the other side stopped hearing you. Started
     * while Fog is in front (calls start from the call screen), as Android requires.
     */
    @Command
    fun call(invoke: Invoke) {
        val args = invoke.getArgs()
        val service = Intent(activity, CallService::class.java).putExtra("video", args.optBoolean("video", false))
        try {
            if (args.optBoolean("on", false)) activity.startService(service) else activity.stopService(service)
        } catch (e: Exception) {
            // In the background already (Android refuses to start it from there): the call goes on in front.
            Log.w("Fog", "call service: ${e.message}")
        }
        invoke.resolve()
    }

    /**
     * App lock secrets: HMAC under a key in the Android Keystore (hardware-backed, never leaves it), so
     * the page gets the same 32 bytes every time, but only on this phone. `bio: false`: the device key,
     * no prompt; it binds the PIN to this phone, so a copied database can't be brute-forced elsewhere.
     * `bio: true`: a key usable only right after a strong (Class 3) fingerprint or face check, and
     * destroyed by Android when a new fingerprint or face is enrolled. `create` replaces it.
     */
    @Command
    fun secret(invoke: Invoke) {
        val args = invoke.getArgs()
        val bio = args.optBoolean("bio", false)
        try {
            if (!bio) return invoke.resolve(JSObject().apply { put("secret", hmac(lockKey(DEVICE_KEY, false, false)!!)) })
            val key = lockKey(BIO_KEY, true, args.optBoolean("create", false)) ?: return invoke.reject("no key", "invalidated")
            val mac = Mac.getInstance("HmacSHA256").apply { init(key) }
            activity.runOnUiThread {
                val prompt = BiometricPrompt(activity as FragmentActivity, ContextCompat.getMainExecutor(activity), object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            invoke.resolve(JSObject().apply { put("secret", hmac(result.cryptoObject!!.mac!!)) })
                        } catch (e: Exception) {
                            invoke.reject(e.message, "failed")
                        }
                    }
                    override fun onAuthenticationError(code: Int, msg: CharSequence) {
                        val cancelled = code == BiometricPrompt.ERROR_USER_CANCELED || code == BiometricPrompt.ERROR_NEGATIVE_BUTTON || code == BiometricPrompt.ERROR_CANCELED
                        invoke.reject(msg.toString(), if (cancelled) "cancelled" else "failed")
                    }
                })
                val info = BiometricPrompt.PromptInfo.Builder()
                    .setTitle("Unlock Fog")
                    .setNegativeButtonText("Cancel")
                    .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                    .build()
                prompt.authenticate(info, BiometricPrompt.CryptoObject(mac))
            }
        } catch (_: KeyPermanentlyInvalidatedException) {
            forgetKey(BIO_KEY)
            invoke.reject("biometrics changed", "invalidated")
        } catch (e: Exception) {
            invoke.reject(e.message, "failed")
        }
    }

    /** "biometric" when a strong fingerprint or face unlock is set up, else "". */
    @Command
    fun biometry(invoke: Invoke) {
        val ok = BiometricManager.from(activity).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS
        invoke.resolve(JSObject().apply { put("kind", if (ok) "biometric" else "") })
    }

    @Command
    fun forget(invoke: Invoke) {
        forgetKey(BIO_KEY)
        invoke.resolve()
    }

    /** App lock on: keep Fog's chats out of the recent apps thumbnail (Android 13+; screenshots still work). */
    @Command
    fun privacy(invoke: Invoke) {
        val on = invoke.getArgs().optBoolean("on", false)
        activity.runOnUiThread { if (Build.VERSION.SDK_INT >= 33) activity.setRecentsScreenshotEnabled(!on) }
        invoke.resolve()
    }

    /** Fog's own theme can differ from the phone's: color the strips behind the system bars, and their icons, to match it. */
    @Command
    fun theme(invoke: Invoke) {
        val args = invoke.getArgs()
        val dark = args.optBoolean("dark", false)
        activity.runOnUiThread {
            val view = activity.window.decorView
            runCatching { view.setBackgroundColor(Color.parseColor(args.optString("bar"))) }
            WindowCompat.getInsetsController(activity.window, view).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
        }
        invoke.resolve()
    }

    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun forgetKey(alias: String) = runCatching { keystore().deleteEntry(alias) }
    private fun hmac(mac: Mac) = Base64.encodeToString(mac.doFinal("fog/applock".toByteArray()), Base64.NO_WRAP)
    private fun hmac(key: SecretKey) = hmac(Mac.getInstance("HmacSHA256").apply { init(key) })

    /** The key under `alias`, made if missing (or replaced, with `fresh`). A missing biometric key that isn't being made: null. */
    private fun lockKey(alias: String, bio: Boolean, fresh: Boolean): SecretKey? {
        val ks = keystore()
        if (fresh) ks.deleteEntry(alias)
        (ks.getKey(alias, null) as SecretKey?)?.let { return it }
        if (bio && !fresh) return null
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
        if (bio) {
            spec.setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
            if (Build.VERSION.SDK_INT >= 30) spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
            else {
                @Suppress("DEPRECATION")
                spec.setUserAuthenticationValidityDurationSeconds(-1)
            }
        }
        // ponytail: TEE-backed; StrongBox (setIsStrongBoxBacked) with a fallback if hardware attacks matter.
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore").apply { init(spec.build()) }.generateKey()
    }

    /**
     * Updates: offer the newest release's APK. Android itself checks it's signed with the same key as
     * the installed app before it installs anything, so a swapped download can't take over Fog.
     */
    private fun checkForUpdate() = thread {
        try {
            val latest = JSONObject(URL("$RELEASES/latest.json").readText()).getString("version").removePrefix("v")
            val mine = activity.packageManager.getPackageInfo(activity.packageName, 0).versionName ?: return@thread
            if (!newer(latest, mine)) return@thread
            activity.runOnUiThread {
                AlertDialog.Builder(activity)
                    .setTitle("Update available")
                    .setMessage("Fog $latest is out (you have $mine). Download and install it now?")
                    .setPositiveButton("Update") { _, _ -> download(latest) }
                    .setNegativeButton("Later", null)
                    .show()
            }
        } catch (_: Exception) {
            // Offline or no release yet: ask again next launch.
        }
    }

    private fun download(version: String) {
        val dm = activity.getSystemService(DownloadManager::class.java)
        val id = dm.enqueue(
            DownloadManager.Request(Uri.parse("$RELEASES/Fog-Android.apk"))
                .setTitle("Fog $version")
                .setMimeType("application/vnd.android.package-archive")
                .setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, "Fog-$version.apk")
        )
        val done = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1) != id) return
                activity.unregisterReceiver(this)
                val apk = dm.getUriForDownloadedFile(id) ?: return
                activity.startActivity(
                    Intent(Intent.ACTION_VIEW)
                        .setDataAndType(apk, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
        }
        ContextCompat.registerReceiver(activity, done, IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE), ContextCompat.RECEIVER_EXPORTED)
    }
}

/** Pushes that arrive while Fog is closed. (A replaced token reaches the server the next time Fog opens.) */
class FogMessagingService : FirebaseMessagingService() {
    // Calls arrive as data-only pushes (messages are notifications Android shows by itself).
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["type"] == "call") Ringing.show(this)
    }
}

/**
 * An incoming call while Fog is closed: a full-screen ringing screen over the lock screen (or a
 * heads-up if Android doesn't allow full-screen), with the ringtone, until it's answered, declined
 * or 45 seconds pass. The push says only that there's a call; Fog shows who once it opens.
 */
object Ringing {
    private const val CHANNEL = "calls"
    private const val ID = 4242

    fun show(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Calls", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                    AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build(),
                )
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 800, 700, 800, 700)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            },
        )
        val open = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)!!.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra("fog_call", true)
        }
        val answer = PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val decline = PendingIntent.getBroadcast(ctx, 1, Intent(ctx, DeclineCall::class.java), PendingIntent.FLAG_IMMUTABLE)
        val caller = Person.Builder().setName("Fog").setImportant(true).build()
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_fog_notification)
            .setContentTitle("Incoming call")
            .setContentText("Open Fog to answer")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(true)
            .setContentIntent(answer)
            .setFullScreenIntent(answer, true)
            .setTimeoutAfter(45_000)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer))
            .build()
        n.flags = n.flags or Notification.FLAG_INSISTENT // keep ringing, like a phone call
        nm.notify(ID, n)
    }

    fun stop(ctx: Context) = ctx.getSystemService(NotificationManager::class.java).cancel(ID)
}

/**
 * A call in progress: a foreground service of type microphone (plus camera in video calls), so the
 * call keeps sending your voice while Fog is in the background, with an ongoing "Fog call in
 * progress" notification that takes you back to it. It holds no media itself; the web view does.
 * Started with startService while Fog is in front (so a failed startForeground can't crash the app).
 */
class CallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Ongoing calls", NotificationManager.IMPORTANCE_LOW))
        val open = packageManager.getLaunchIntentForPackage(packageName)!!.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val tap = PendingIntent.getActivity(this, 2, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_fog_notification)
            .setContentTitle("Fog call in progress")
            .setContentText("Tap to return to the call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(tap)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
        // Only the kinds it has permission for (Android 14+ refuses the service otherwise); the page
        // asked for the microphone (and camera) before the call started.
        val granted = { p: String -> ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED }
        var type = 0
        if (granted(Manifest.permission.RECORD_AUDIO)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        if (intent?.getBooleanExtra("video", false) == true && granted(Manifest.permission.CAMERA)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        if (type == 0) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            ServiceCompat.startForeground(this, ID, n, type)
        } catch (e: Exception) {
            Log.w("Fog", "call service: ${e.message}")
            stopSelf()
        }
        return START_NOT_STICKY
    }

    // Fog swiped away from recents: the web view (and the call) is gone, so is the notification.
    override fun onTaskRemoved(rootIntent: Intent?) {
        stopSelf()
    }

    private companion object {
        const val CHANNEL = "call"
        const val ID = 4343
    }
}

/** "Decline" on the ringing screen: stop ringing. (The caller sees no answer.) */
class DeclineCall : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = Ringing.stop(context)
}

/** "0.10.0" > "0.9.3": compare dotted numbers part by part. */
internal fun newer(a: String, b: String): Boolean {
    val x = a.split('.').map { it.takeWhile(Char::isDigit).toIntOrNull() ?: 0 }
    val y = b.split('.').map { it.takeWhile(Char::isDigit).toIntOrNull() ?: 0 }
    for (i in 0 until maxOf(x.size, y.size)) {
        val d = x.getOrElse(i) { 0 } - y.getOrElse(i) { 0 }
        if (d != 0) return d > 0
    }
    return false
}
