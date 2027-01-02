package com.blasti.dz;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.reflect.Method;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.SocketException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;
/**
 * BLASTI Native Status — exposes build/runtime status flags to the web app.
 *
 * WHY THIS PLUGIN EXISTS (Android crash fix, Sept 2026)
 * ─────────────────────────────────────────────────────────────────────
 * Without android/app/google-services.json the google-services Gradle plugin
 * is skipped (see the try/catch at the bottom of app/build.gradle), so
 * Firebase is never initialized in the app process. The web layer then calls
 * PushNotifications.register() on boot (apps/web/src/lib/push-registration.ts),
 * and the Capacitor plugin does:
 *
 *     FirebaseMessaging.getInstance()  ← throws IllegalStateException
 *         "Default FirebaseApp is not initialized in this process"
 *
 * Because that throws on the CapacitorPlugins HandlerThread, the whole
 * process died with a FATAL EXCEPTION on every launch where the
 * POST_NOTIFICATIONS permission had already been granted (seen 8× in the
 * uploaded logcat).
 *
 * This plugin fixes the native side of that failure mode:
 *   1. initializeFirebase() installs a PLACEHOLDER default FirebaseApp when
 *      google-services.json is absent, so register() degrades to an async
 *      registrationError event instead of throwing. With google-services.json
 *      present it is a no-op (FirebaseInitProvider already initialized the
 *      real app).
 *   2. isFirebaseReady() lets the web layer detect an unconfigured Firebase
 *      and skip the FCM flow entirely (no pointless permission prompt).
 *
 * All Firebase access is reflective so this class never needs a compile-time
 * dependency on Firebase (the push plugin provides the classes at runtime).
 *
 * 0.7.05 — GOOGLE PLAY POLICY SPLIT: the SERVER-DELIVERED update engine
 * (downloadUpdate / getDownloadProgress / installUpdate / installDeltaUpdate,
 * the DownloadManager plumbing, the package-installer intents, the
 * REQUEST_INSTALL_PACKAGES permission ladder and the BLSTDLT1 delta patcher)
 * moved to BlastiUpdateInstaller — a plugin class that exists ONLY in the
 * `direct` Gradle flavor (app/src/direct/java/…). The `play` flavor (the
 * Google Play AAB) compiles no update code at all and its manifest carries
 * no install permission. The shared prefs file ("blasti-update") and the
 * staged APK name ("blasti-update.apk") stay defined here so this class's
 * diagnostics row and clearWebviewData cleanup keep working on both flavors.
 */
@CapacitorPlugin(name = "BlastiNativeStatus")
public class BlastiNativeStatus extends Plugin {

    private static final String TAG = "BLASTI";

    /** Exact message fragment thrown by FirebaseApp.getInstance() when uninitialized. */
    static final String FIREBASE_MISSING_MESSAGE = "Default FirebaseApp is not initialized";

    /** Fixed file name for downloaded update APKs (external files /Download). */
    private static final String UPDATE_APK_NAME = "blasti-update.apk";

    // ─── Update-install ladder state (SHARED constants — 0.7.05) ─────────────
    // The update ENGINE (DownloadManager download, package installer, BLSTDLT1
    // delta patcher, install-permission ladder) moved to BlastiUpdateInstaller
    // — the DIRECT-flavor plugin (app/src/direct/java/…, registered by
    // BlastiFlavorPlugins). The PLAY flavor (Google Play AAB) compiles no
    // update engine at all and its merged manifest carries NO
    // REQUEST_INSTALL_PACKAGES permission. Only these shared constants stay:
    // getDiagnostics reports the staged APK and clearWebviewData cleans it +
    // the ladder prefs up, and the names MUST stay identical to what the
    // direct plugin writes (older builds keep cleaning up after newer ones).

    /** Prefs file holding the pending-install ladder state (shared with BlastiUpdateInstaller). */
    private static final String UPDATE_PREFS = "blasti-update";
    /** Absolute path of the APK waiting for its post-settings resume launch. */
    private static final String KEY_PENDING_APK = "pendingInstallApkPath";
    /** How many times the gate has opened the settings screen for this APK. */
    private static final String KEY_SETTINGS_OPENS = "installSettingsOpens";

    private android.content.SharedPreferences updatePrefs() {
        return getContext().getSharedPreferences(UPDATE_PREFS, Context.MODE_PRIVATE);
    }

    private void clearPendingInstallState() {
        try {
            updatePrefs().edit().remove(KEY_PENDING_APK).remove(KEY_SETTINGS_OPENS).apply();
        } catch (Throwable ignored) { }
    }

    /** tri-state: null = not yet probed, true = real config, false = placeholder/absent. */
    private static volatile Boolean firebaseReady = null;

    // ─── Static API (used by MainActivity) ──────────────────────────────────────

    /**
     * True when a REAL Firebase configuration is present in this build
     * (google-services.json compiled in and auto-initialized).
     * A placeholder app installed by {@link #initializeFirebase} does NOT count.
     */
    public static boolean isFirebaseInitialized() {
        return Boolean.TRUE.equals(firebaseReady);
    }

    /**
     * Ensure a default FirebaseApp exists in this process.
     *
     * <ul>
     *   <li>Real build (google-services.json): the auto-init provider already
     *       created it — this verifies and reports ready.</li>
     *   <li>Unconfigured build: installs a placeholder app so that a stray
     *       PushNotifications.register() call fails ASYNC (registrationError)
     *       instead of throwing on the CapacitorPlugins thread and killing
     *       the process.</li>
     * </ul>
     *
     * Safe to call multiple times; the probe runs at most once.
     */
    public static void initializeFirebase(Context context) {
        if (firebaseReady != null) {
            return;
        }
        synchronized (BlastiNativeStatus.class) {
            if (firebaseReady != null) {
                return;
            }
            firebaseReady = tryInitializeFirebase(context);
        }
    }

    /**
     * Matches the exact "Default FirebaseApp is not initialized" failure chain
     * (wrapped by InvocationTargetException / RuntimeException by reflection
     * and the Capacitor bridge). Used by MainActivity's crash guard.
     */
    static boolean isFirebaseNotInitializedError(Throwable error) {
        Throwable current = error;
        while (current != null) {
            if (current instanceof IllegalStateException) {
                String message = current.getMessage();
                if (message != null && message.contains(FIREBASE_MISSING_MESSAGE)) {
                    return true;
                }
            }
            current = current.getCause();
        }
        return false;
    }

    // ─── Plugin Methods (callable from the web app) ─────────────────────────────

    // ─── Client attestation (Secrecy-0.6.48) ───────────────────────────────
    // HMAC secret for the `x-blasti-attest` login/request header. Lives ONLY
    // inside the APK (this class) — never in the shared web bundle — so a
    // plain browser cannot forge the mobile-app identity. Rotate for
    // production by shipping a release build with this constant changed AND
    // setting BLASTI_ATTEST_SECRET_MOBILE on the VPS.
    private static final String ATTEST_SECRET =
        "blasti-attest-mobile-dev-key-rotate-in-production";

    /**
     * Secrecy-0.6.48 — signed client attestation ("prove this login really
     * comes from the BLASTI android app"). The web request pipeline
     * (apps/web lib/client-attestation.ts) calls this via the Capacitor
     * bridge and attaches the returned value as `x-blasti-attest` on API
     * requests; the cloud verifies the HMAC-SHA256 signature, the ±5min
     * timestamp window and the nonce replay cache before trusting any
     * 'mobile' platform claim (apps/api lib/auth.ts).
     *
     * Format: v1.mobile.<tsMs>.<nonce>.<hex-hmac(platform|tsMs|nonce)>
     */
    @PluginMethod
    public void getAttestation(PluginCall call) {
        JSObject result = new JSObject();
        try {
            String platform = "mobile";
            String tsMs = String.valueOf(System.currentTimeMillis());
            byte[] nonceBytes = new byte[12];
            new java.security.SecureRandom().nextBytes(nonceBytes);
            StringBuilder nonceHex = new StringBuilder(nonceBytes.length * 2);
            for (byte b : nonceBytes) {
                nonceHex.append(String.format("%02x", b));
            }
            String nonce = nonceHex.toString();

            javax.crypto.Mac mac = javax.crypto.Mac.getInstance("HmacSHA256");
            mac.init(new javax.crypto.spec.SecretKeySpec(
                ATTEST_SECRET.getBytes("UTF-8"), "HmacSHA256"));
            byte[] sig = mac.doFinal((platform + "|" + tsMs + "|" + nonce).getBytes("UTF-8"));
            StringBuilder sigHex = new StringBuilder(sig.length * 2);
            for (byte b : sig) {
                sigHex.append(String.format("%02x", b));
            }

            result.put("value", "v1." + platform + "." + tsMs + "." + nonce + "." + sigHex);
            call.resolve(result);
        } catch (Exception e) {
            Log.e(TAG, "getAttestation failed", e);
            call.reject("attestation unavailable");
        }
    }

    // ═══ 0.6.126 — REAL DEVICE NAME (user requirement: "installed app the
    // device should be able to get the device name and announce it in
    // discovery"). Through 0.6.125 the phone announced the literal string
    // "BLASTI App" on the UDP beacon and registered orphan rows named
    // "BLASTI App (Phone)" — the manager's discovery cards could never show
    // which physical phone was which. Resolution chain (first non-empty
    // wins):
    //   1. Settings.Global "device_name" — the owner-renamed device
    //      (Settings → About phone → Device name; stock Android + most
    //      brands honor it).
    //   2. Settings.System "device_name" — some vendors store it there.
    //   3. The Bluetooth adapter name — commonly user-personalized.
    //   4. Build.MANUFACTURER + Build.MODEL — the brand default name
    //      (e.g. "Xiaomi 2311DRK48G"), title-cased for display.
    // 0.7.14 — step 0 (ro.product.marketname) was added BEFORE the chain:
    // the devices registry wants the hardware MODEL ("Poco X6 Pro",
    // "Redmi Note 8") even when the owner renamed the phone.
    // NEVER a secret: display name only — safe to broadcast on the LAN.
    @PluginMethod
    public void getDeviceName(PluginCall call) {
        JSObject result = new JSObject();
        String name = "";
        // 0 — 0.7.14: OEM marketing model name ("Poco X6 Pro", "Redmi Note 8").
        // Checked FIRST because the devices registry wants the hardware
        // model, while owners often rename their phone to a personal name.
        // Xiaomi/Redmi/Poco expose ro.product.marketname (plus vendor/odm
        // variants on some SKUs); brands without it fall through to the
        // next steps unchanged.
        String market = systemProperty(new String[]{
            "ro.product.marketname",
            "ro.product.vendor.marketname",
            "ro.product.odm.marketname",
            "ro.product.system.marketname",
        });
        if (!market.isEmpty()) name = market;
        // 1 + 2 — the OS-level user-assigned name (only when step 0 missed).
        if (name.isEmpty()) {
            try {
                android.content.Context ctx = getContext();
                android.content.ContentResolver cr = ctx.getContentResolver();
                String global = android.provider.Settings.Global.getString(cr, "device_name");
                if (global != null && !global.trim().isEmpty()) {
                    name = global.trim();
                } else {
                    String sys = android.provider.Settings.System.getString(cr, "device_name");
                    if (sys != null && !sys.trim().isEmpty()) name = sys.trim();
                }
            } catch (Throwable t) {
                Log.w(TAG, "getDeviceName: settings lookup failed", t);
            }
        }
        // 3 — Bluetooth name (user-personalized on many devices).
        if (name.isEmpty()) {
            try {
                android.bluetooth.BluetoothAdapter adapter = android.bluetooth.BluetoothAdapter.getDefaultAdapter();
                if (adapter != null && adapter.isEnabled()) {
                    String bt = adapter.getName();
                    if (bt != null && !bt.trim().isEmpty()) name = bt.trim();
                }
            } catch (Throwable t) {
                Log.w(TAG, "getDeviceName: bluetooth lookup failed", t);
            }
        }
        // 4 — brand default name (manufacturer + model), title-cased.
        String manufacturer = "";
        String model = "";
        try {
            manufacturer = android.os.Build.MANUFACTURER == null ? "" : android.os.Build.MANUFACTURER.trim();
            model = android.os.Build.MODEL == null ? "" : android.os.Build.MODEL.trim();
        } catch (Throwable ignored) { }
        if (name.isEmpty() && !manufacturer.isEmpty() && !model.isEmpty()) {
            name = titleCaseDeviceName(manufacturer) + " " + titleCaseDeviceName(model);
        } else if (name.isEmpty() && !model.isEmpty()) {
            name = titleCaseDeviceName(model);
        } else if (name.isEmpty()) {
            name = "BLASTI App";
        }
        result.put("name", name);
        result.put("manufacturer", manufacturer);
        result.put("model", model);
        call.resolve(result);
    }

    /** Read the first non-empty system property from the list (reflection). */
    private static String systemProperty(String[] props) {
        try {
            Class<?> sp = Class.forName("android.os.SystemProperties");
            java.lang.reflect.Method get = sp.getMethod("get", String.class);
            for (String prop : props) {
                try {
                    String v = (String) get.invoke(null, prop);
                    if (v != null && !v.trim().isEmpty()) return v.trim();
                } catch (Throwable ignored) { }
            }
        } catch (Throwable t) {
            Log.w(TAG, "systemProperty lookup unavailable", t);
        }
        return "";
    }

    /** Title-case a brand/model segment ("XIAOMI" → "Xiaomi", "2311DRK48G" unchanged). */
    private static String titleCaseDeviceName(String segment) {
        if (segment == null || segment.isEmpty()) return "";
        String lower = segment.toLowerCase(java.util.Locale.US);
        String[] parts = lower.split("\\s+");
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            String p = parts[i];
            if (p.isEmpty()) continue;
            // Keep pure model codes as-is (e.g. "2311drk48g" → only the
            // numeric prefix is real; leave alnum-heavy tokens untouched).
            boolean looksLikeModelCode = p.replaceAll("[^a-z0-9]", "").length() >= 6
                && p.replaceAll("[0-9]", "").length() <= 3;
            if (looksLikeModelCode) {
                if (out.length() > 0) out.append(' ');
                out.append(p.toUpperCase(java.util.Locale.US));
            } else {
                if (out.length() > 0) out.append(' ');
                out.append(Character.toUpperCase(p.charAt(0)));
                if (p.length() > 1) out.append(p.substring(1));
            }
        }
        return out.length() > 0 ? out.toString() : segment;
    }

    /**
     * Reports whether FCM push is usable in this build. The web app's
     * push-registration.ts queries this before touching PushNotifications so
     * an unconfigured build skips the FCM flow gracefully.
     */
    @PluginMethod
    public void isFirebaseReady(PluginCall call) {
        JSObject result = new JSObject();
        boolean ready = isFirebaseInitialized();
        result.put("ready", ready);
        result.put(
            "reason",
            ready
                ? "ok"
                : "google-services.json is missing from android/app/ — FCM push disabled"
        );
        call.resolve(result);
    }

    /**
     * Stable device identity for install tracking (Public App Settings).
     *
     * Returns the Widevine MediaDrm device ID — an OS-level identity that
     * SURVIVES uninstall → reinstall cycles and needs NO runtime permission.
     * ANDROID_ID alone is regenerated on every reinstall (Android 8+), so it
     * is only a last-resort fallback: the cloud dedupes devices by the hash
     * of this value, so a stable source here is what keeps one physical
     * phone counted exactly once.
     *
     * Also returns the app's own versionName so the phone reports the exact
     * installed version for per-version active-device tracking.
     */
    @PluginMethod
    public void getStableDeviceId(PluginCall call) {
        JSObject result = new JSObject();
        String stableId = "";
        String source = "unavailable";
        try {
            // Widevine UUID: edef8ba9-79d6-4ace-a3c8-27dcd51d21ed
            java.util.UUID WIDEVINE_UUID = new java.util.UUID(0xEDEF8BA979D64ACEL, 0xA3C827DCD51D21EDL);
            android.media.MediaDrm mediaDrm = new android.media.MediaDrm(WIDEVINE_UUID);
            // PROPERTY_DEVICE_UNIQUE_ID is the real MediaDrm constant (API 18+);
            // PROPERTY_DEVICE_ID does not exist and broke compileDebugJavaWithJavac.
            byte[] drmId = mediaDrm.getPropertyByteArray(android.media.MediaDrm.PROPERTY_DEVICE_UNIQUE_ID);
            mediaDrm.release();
            StringBuilder hex = new StringBuilder(drmId.length * 2);
            for (byte b : drmId) {
                hex.append(Character.forDigit((b >> 4) & 0xF, 16));
                hex.append(Character.forDigit(b & 0xF, 16));
            }
            stableId = hex.toString();
            source = "mediadrm-widevine";
        } catch (Throwable t) {
            Log.w(TAG, "Widevine device id unavailable — falling back to ANDROID_ID", t);
        }
        if (stableId.isEmpty()) {
            try {
                String androidId = android.provider.Settings.Secure.getString(
                    getContext().getContentResolver(),
                    android.provider.Settings.Secure.ANDROID_ID
                );
                if (androidId != null && !androidId.isEmpty()) {
                    stableId = androidId;
                    source = "android-id";
                }
            } catch (Throwable t2) {
                Log.w(TAG, "ANDROID_ID unavailable too", t2);
            }
        }
        result.put("deviceId", stableId);
        result.put("source", source);
        try {
            android.content.pm.PackageInfo pi = getContext().getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0);
            result.put("appVersion", pi.versionName);
        } catch (Throwable t) {
            // version reporting is best-effort
        }
        call.resolve(result);
    }

    // ─── App version reporting (0.7.05: the update ENGINE — DownloadManager
    // download, package installer, delta patcher — lives in BlastiUpdateInstaller,
    // the direct-flavor plugin; this class only reports the installed version) ──

    /**
     * Real installed version for update checks. The web bundle ships a stale
     * hardcoded APP_VERSION, so update checks on Android MUST use this.
     */
    @PluginMethod
    public void getAppInfo(PluginCall call) {
        JSObject result = new JSObject();
        try {
            android.content.pm.PackageInfo pi = getContext().getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0);
            result.put("versionName", pi.versionName == null ? "" : pi.versionName);
            long code = android.os.Build.VERSION.SDK_INT >= 28
                ? pi.getLongVersionCode()
                : pi.versionCode;
            result.put("versionCode", code);
        } catch (Throwable t) {
            Log.w(TAG, "getAppInfo failed", t);
            call.reject("unavailable", t.getMessage());
            return;
        }
        call.resolve(result);
    }

    /**
     * Mobile "this page could not load" diagnostics — Task: on-device recovery.
     *
     * Returns everything the in-app diagnostics sheet needs to explain the
     * state of the shell in ONE call: the REAL installed version (versionName
     * + versionCode straight from PackageManager — the same values the update
     * system uses), the platform build, the WebView engine version (from the
     * live User-Agent — a stale/old WebView explains modern-JS render
     * failures), and whether a downloaded update APK is still pending.
     *
     * Every field is best-effort: a failure to read one never rejects the
     * whole call — the sheet degrades to fewer rows instead of dying.
     */
    @PluginMethod
    public void getDiagnostics(PluginCall call) {
        JSObject result = new JSObject();
        try {
            android.content.pm.PackageInfo pi = getContext().getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0);
            result.put("versionName", pi.versionName == null ? "" : pi.versionName);
            long code = android.os.Build.VERSION.SDK_INT >= 28
                ? pi.getLongVersionCode()
                : pi.versionCode;
            result.put("versionCode", code);
        } catch (Throwable t) {
            Log.w(TAG, "getDiagnostics: getAppInfo failed", t);
            result.put("versionName", "");
            result.put("versionCode", -1);
        }
        try {
            result.put("packageName", getContext().getPackageName());
        } catch (Throwable ignored) { }
        result.put("androidSdk", android.os.Build.VERSION.SDK_INT);
        result.put("deviceModel", android.os.Build.MODEL == null ? "" : android.os.Build.MODEL);
        result.put("manufacturer", android.os.Build.MANUFACTURER == null ? "" : android.os.Build.MANUFACTURER);
        // WebView engine version straight from the live UA string — e.g.
        // "…; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0…"
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                String ua = getBridge().getWebView().getSettings().getUserAgentString();
                result.put("userAgent", ua == null ? "" : ua);
            }
        } catch (Throwable t) {
            Log.w(TAG, "getDiagnostics: userAgent failed", t);
        }
        // Is a downloaded update APK sitting on disk right now? (the phone
        // downloaded but did not finish installing an update)
        try {
            java.io.File apk = new java.io.File(
                getContext().getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS),
                UPDATE_APK_NAME);
            result.put("pendingUpdateApk", apk.exists() && apk.length() > 0);
            result.put("pendingUpdateApkBytes", apk.exists() ? apk.length() : 0);
        } catch (Throwable ignored) {
            result.put("pendingUpdateApk", false);
        }
        call.resolve(result);
    }

    /**
     * Recovery "reset shell data" — clears EVERYTHING the WebView persisted:
     *   • HTTP cache (WebView.clearCache) — stale asset responses,
     *   • localStorage / IndexedDB / Web SQL (WebStorage.deleteAllData) — the
     *     poisoned-state killer (a broken session, an old offline schema,
     *     a dead last-good server URL from a previous build),
     *   • cookies (CookieManager.removeAllCookies),
     *   • Service Worker registrations + Cache Storage (the app_webview
     *     "Service Worker" directory — no SW is registered today, but a
     *     future build or a plugin could register one; clearing keeps the
     *     reset honest),
     *   • the pending update APK (blasti-update.apk) so a corrupted download
     *     is never retried.
     *
     * Called from the in-app diagnostics sheet's "reset app data" action
     * (with a confirm dialog) when the shell cannot heal itself. The web
     * layer reloads after this resolves.
     */
    @PluginMethod
    public void clearWebviewData(PluginCall call) {
        int cleared = 0;
        // 1. HTTP cache
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().clearCache(true);
                cleared++;
            }
        } catch (Throwable t) {
            Log.w(TAG, "clearWebviewData: clearCache failed", t);
        }
        // 2. localStorage / IndexedDB / Web SQL
        try {
            android.webkit.WebStorage.getInstance().deleteAllData();
            cleared++;
        } catch (Throwable t) {
            Log.w(TAG, "clearWebviewData: WebStorage failed", t);
        }
        // 3. Cookies
        try {
            android.webkit.CookieManager.getInstance().removeAllCookies(null);
            android.webkit.CookieManager.getInstance().flush();
            cleared++;
        } catch (Throwable t) {
            Log.w(TAG, "clearWebviewData: cookies failed", t);
        }
        // 4. Service Worker registrations + Cache Storage (best-effort dir wipe)
        try {
            java.io.File swDir = new java.io.File(
                getContext().getCacheDir().getParentFile(), "app_webview/Service Worker");
            if (!swDir.exists()) {
                // Some WebView versions use a different profile root layout.
                swDir = new java.io.File(getContext().getDataDir(), "app_webview/Service Worker");
            }
            deleteRecursively(swDir);
            cleared++;
        } catch (Throwable t) {
            Log.w(TAG, "clearWebviewData: SW dir failed", t);
        }
        // 5. The downloaded update APK (a corrupted/partial download must not
        //    be re-offered by the next update check)
        try {
            java.io.File apk = new java.io.File(
                getContext().getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS),
                UPDATE_APK_NAME);
            if (apk.exists()) apk.delete();
        } catch (Throwable ignored) { }
        // 6. The install-permission ladder state (a pending APK that no
        //    longer exists must never auto-launch on resume).
        clearPendingInstallState();
        JSObject result = new JSObject();
        result.put("ok", true);
        result.put("clearedSteps", cleared);
        call.resolve(result);
    }

    /** Depth-bounded recursive delete used by clearWebviewData (SW directory). */
    private static void deleteRecursively(java.io.File file) {
        if (file == null || !file.exists()) return;
        java.io.File[] children = file.listFiles();
        if (children != null) {
            for (java.io.File child : children) {
                deleteRecursively(child);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    /**
     * Connection classification for "auto-download only on Wi-Fi":
     * { connectionType: wifi|cellular|ethernet|vpn|none|unknown,
     *   isWifi, isUnmetered } — ACCESS_NETWORK_STATE is already granted.
     */
    @PluginMethod
    public void getNetworkInfo(PluginCall call) {
        JSObject result = new JSObject();
        String connectionType = "unknown";
        boolean isWifi = false;
        boolean isUnmetered = false;
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                android.net.Network active = cm.getActiveNetwork();
                if (active == null) {
                    connectionType = "none";
                } else {
                    android.net.NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                    if (caps != null) {
                        if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) {
                            connectionType = "wifi";
                            isWifi = true;
                        } else if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR)) {
                            connectionType = "cellular";
                        } else if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)) {
                            connectionType = "ethernet";
                            isWifi = true;
                        } else if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN)) {
                            // VPN: the underlying transports are folded in on
                            // modern Android; when they are not, don't block.
                            connectionType = "vpn";
                            isWifi = true;
                        }
                        isUnmetered = caps.hasCapability(
                            android.net.NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
                    }
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "getNetworkInfo failed", t);
        }
        result.put("connectionType", connectionType);
        result.put("isWifi", isWifi);
        result.put("isUnmetered", isUnmetered);
        call.resolve(result);
    }



    // ─── Lock-screen notifications (channels + full-screen alerts) ──────────


    /** Channel that surfaces ticket calls / critical alerts ON the lock screen. */
    static final String LOCKSCREEN_CHANNEL_ID = "blasti-lockscreen";
    /** 0.8.10 — v2 channels with bundled blasti_alarm.wav + USAGE_ALARM + call vibration. */
    static final String LOCKSCREEN_CHANNEL_ID_V2 = "blasti-lockscreen-v2";

    /** Default-importance channel for non-critical notifications. */
    static final String GENERAL_CHANNEL_ID = "blasti-general";

    /** Turn-alert channel (v1 legacy + v2 alarm-sound channel used by FCM/JS). */
    static final String TURN_ALERT_CHANNEL_ID = "blasti-turn-alert";
    static final String TURN_ALERT_CHANNEL_ID_V2 = "blasti-turn-alert-v2";

    /** Pending turn-call persistence keys (shared by FCM, notifyLockscreen & JS). */
    static final String KEY_PENDING_CALL_RES_ID = "pendingTurnCallReservationId";
    static final String KEY_PENDING_CALL_TICKET = "pendingTurnCallTicket";
    static final String KEY_PENDING_CALL_AGENCY = "pendingTurnCallAgency";
    static final String KEY_PENDING_CALL_COUNTER = "pendingTurnCallCounter";
    static final String KEY_PENDING_CALL_AT = "pendingTurnCallAt";
    private static final long[] CALL_VIBRATION_PATTERN = new long[]{ 0, 500, 300, 500, 300, 800 };

    /** Prefs file shared with BlastiNotificationDismissReceiver. */
    static final String NATIVE_PREFS_FILE = "blasti-native-prefs";
    static final String KEY_LOCKSCREEN_TAKEOVER = "lockscreenTakeover";

    /**
     * Create the BLASTI notification channels exactly the way the lock-screen
     * UI needs them:
     *   • blasti-lockscreen — IMPORTANCE_HIGH (heads-up + lock screen),
     *     VISIBILITY_PUBLIC (full content readable on the lock screen),
     *     vibration + lights; used for turn-called alerts.
     *   • blasti-turn-alert — IMPORTANCE_HIGH + PUBLIC: the channel the FCM
     *     payload and the Capacitor LocalNotifications fallback both target
     *     (creating it here fixes background pushes landing on the OS default
     *     low-importance channel).
     *   • blasti-general — IMPORTANCE_DEFAULT, PRIVATE visibility.
     * Idempotent — safe to call on every app start.
     */
    @PluginMethod
    public void ensureNotificationChannels(PluginCall call) {
        JSObject result = new JSObject();
        try {
            boolean ok = ensureNotificationChannelsInternal(getContext());
            if (!ok) {
                if (call != null) call.reject("notification-manager-unavailable");
                return;
            }
            result.put("ok", true);
            result.put("channels", new String[]{
                LOCKSCREEN_CHANNEL_ID_V2, TURN_ALERT_CHANNEL_ID_V2,
                LOCKSCREEN_CHANNEL_ID, TURN_ALERT_CHANNEL_ID, GENERAL_CHANNEL_ID
            });
            if (call != null) call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "ensureNotificationChannels failed", t);
            if (call != null) call.reject("channels-failed", t.getMessage());
        }
    }

    private static android.net.Uri resolveAlarmSoundUri(Context context) {
        try {
            int resId = context.getResources().getIdentifier("blasti_alarm", "raw", context.getPackageName());
            if (resId != 0) {
                return android.net.Uri.parse("android.resource://" + context.getPackageName() + "/" + resId);
            }
        } catch (Throwable ignored) { }
        return android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_ALARM);
    }

    /**
     * Real channel setup. Package-private static so BOTH MainActivity boot and
     * cold-start BlastiFirebaseMessagingService can ensure channels exist
     * before calling nm.notify() (otherwise Android 8+ silently drops pushes).
     */
    static boolean ensureNotificationChannelsInternal(Context context) {
        if (context == null) return false;
        if (android.os.Build.VERSION.SDK_INT < 26) {
            return true;
        }
        android.app.NotificationManager nm = (android.app.NotificationManager)
            context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return false;

        android.net.Uri alarmUri = resolveAlarmSoundUri(context);
        android.media.AudioAttributes alarmAttrs = new android.media.AudioAttributes.Builder()
            .setUsage(android.media.AudioAttributes.USAGE_ALARM)
            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        // v2 call-grade channels (immutable in Android 8+, hence -v2 suffix)
        android.app.NotificationChannel lockV2 = new android.app.NotificationChannel(
            LOCKSCREEN_CHANNEL_ID_V2,
            "BLASTI Turn Calls",
            android.app.NotificationManager.IMPORTANCE_HIGH);
        lockV2.setDescription("Incoming-call style ticket alerts (full-screen when locked, floating banner when unlocked)");
        lockV2.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        lockV2.enableVibration(true);
        lockV2.setVibrationPattern(CALL_VIBRATION_PATTERN);
        lockV2.enableLights(true);
        lockV2.setLightColor(android.graphics.Color.parseColor("#10b981"));
        try { lockV2.setBypassDnd(true); } catch (Throwable ignored) { }
        try { if (alarmUri != null) lockV2.setSound(alarmUri, alarmAttrs); } catch (Throwable ignored) { }

        android.app.NotificationChannel turnV2 = new android.app.NotificationChannel(
            TURN_ALERT_CHANNEL_ID_V2,
            "BLASTI Turn Alert",
            android.app.NotificationManager.IMPORTANCE_HIGH);
        turnV2.setDescription("Your-turn alerts with custom alarm sound");
        turnV2.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        turnV2.enableVibration(true);
        turnV2.setVibrationPattern(CALL_VIBRATION_PATTERN);
        turnV2.enableLights(true);
        turnV2.setLightColor(android.graphics.Color.parseColor("#10b981"));
        try { turnV2.setBypassDnd(true); } catch (Throwable ignored) { }
        try { if (alarmUri != null) turnV2.setSound(alarmUri, alarmAttrs); } catch (Throwable ignored) { }

        // Keep legacy v1 channels created for backwards compatibility
        android.app.NotificationChannel lock = new android.app.NotificationChannel(
            LOCKSCREEN_CHANNEL_ID,
            "BLASTI Alerts",
            android.app.NotificationManager.IMPORTANCE_HIGH);
        lock.setDescription("Ticket calls and important BLASTI alerts");
        lock.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        lock.enableVibration(true);
        lock.enableLights(true);
        lock.setLightColor(android.graphics.Color.parseColor("#10b981"));
        try { if (alarmUri != null) lock.setSound(alarmUri, alarmAttrs); } catch (Throwable ignored) { }

        android.app.NotificationChannel turn = new android.app.NotificationChannel(
            TURN_ALERT_CHANNEL_ID,
            "BLASTI Turn Alert (Legacy)",
            android.app.NotificationManager.IMPORTANCE_HIGH);
        turn.setDescription("Legacy your-turn alerts channel");
        turn.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        turn.enableVibration(true);
        turn.enableLights(true);
        turn.setLightColor(android.graphics.Color.parseColor("#10b981"));
        try { if (alarmUri != null) turn.setSound(alarmUri, alarmAttrs); } catch (Throwable ignored) { }

        android.app.NotificationChannel general = new android.app.NotificationChannel(
            GENERAL_CHANNEL_ID,
            "BLASTI",
            android.app.NotificationManager.IMPORTANCE_DEFAULT);
        general.setDescription("General BLASTI notifications");
        general.setLockscreenVisibility(android.app.Notification.VISIBILITY_PRIVATE);

        nm.createNotificationChannel(lockV2);
        nm.createNotificationChannel(turnV2);
        nm.createNotificationChannel(lock);
        nm.createNotificationChannel(turn);
        nm.createNotificationChannel(general);
        return true;
    }

    /**
     * Boot-time hook for MainActivity: create the notification channels and
     * apply the persisted lock-screen flags WITHOUT any web-layer involvement
     * (channels must exist before FCM can post into them; the flags must be
     * applied before any full-screen intent can fire).
     */
    public static void applyLaunchPreferences(Activity activity) {
        try {
            ensureNotificationChannelsInternal(activity.getApplicationContext());
        } catch (Throwable ignored) { }
        applyLockscreenFlags(activity);
    }

    /**
     * Apply the persisted lockscreenTakeover preference to the activity:
     *   • false (DEFAULT) → setShowWhenLocked(false) + setTurnScreenOn(false):
     *     the app can NEVER render over the keyguard — only the notification
     *     shows on the lock screen (full separation).
     *   • true (explicit opt-in from Settings → Notifications) → the legacy
     *     full-screen takeover behavior.
     *
     * Called from MainActivity.onCreate (boot) and from
     * setLockscreenTakeover() (preference change while running).
     */
    private static void applyLockscreenFlags(Activity activity) {
        if (activity == null) return;
        if (android.os.Build.VERSION.SDK_INT < 27) {
            // setShowWhenLocked/setTurnScreenOn exist from API 27; below that
            // the removed manifest flags keep the safe default (never show).
            return;
        }
        try {
            SharedPreferences prefs = activity.getSharedPreferences(NATIVE_PREFS_FILE, Context.MODE_PRIVATE);
            boolean takeover = prefs.getBoolean(KEY_LOCKSCREEN_TAKEOVER, false);
            activity.setShowWhenLocked(takeover);
            activity.setTurnScreenOn(takeover);
        } catch (Throwable t) {
            Log.w(TAG, "applyLockscreenFlags failed", t);
        }
    }

    /**
     * Persist + apply the lockscreenTakeover preference. The web layer calls
     * this whenever the Settings → Notifications toggle changes (and on boot
     * to keep native in sync with the server-side preference).
     * Returns { ok, enabled }.
     */
    @PluginMethod
    public void setLockscreenTakeover(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled", false);
        boolean value = enabled != null && enabled;
        try {
            getContext().getSharedPreferences(NATIVE_PREFS_FILE, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_LOCKSCREEN_TAKEOVER, value)
                .apply();
            Activity activity = bridge != null ? bridge.getActivity() : null;
            if (activity != null) {
                applyLockscreenFlags(activity);
            }
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("enabled", value);
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "setLockscreenTakeover failed", t);
            call.reject("takeover-failed", t.getMessage());
        }
    }

    /**
     * Last turn-notification dismissal recorded by
     * BlastiNotificationDismissReceiver (swipe or Stop action). The web layer
     * compares this against a pending in-app replay on resume and DROPS the
     * replay when the user already stopped the alert from the lock screen.
     * Returns { dismissedAt, dismissedId } (epoch ms, notification id; 0/-1
     * when nothing was ever dismissed).
     */
    @PluginMethod
    public void getTurnDismissState(PluginCall call) {
        try {
            SharedPreferences prefs = getContext().getSharedPreferences(NATIVE_PREFS_FILE, Context.MODE_PRIVATE);
            JSObject result = new JSObject();
            result.put("dismissedAt", prefs.getLong(BlastiNotificationDismissReceiver.KEY_TURN_DISMISSED_AT, 0L));
            result.put("dismissedId", prefs.getInt(BlastiNotificationDismissReceiver.KEY_TURN_DISMISSED_ID, -1));
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "getTurnDismissState failed", t);
            call.reject("dismiss-state-failed", t.getMessage());
        }
    }

    /**
     * Post a lock-screen-ready notification directly through the native
     * NotificationManager (the Capacitor LocalNotifications plugin cannot set
     * full-screen intents or lock-screen visibility from JS):
     *   • VISIBILITY_PUBLIC on the blasti-lockscreen channel → full content on
     *     the lock screen;
     *   • OPTIONAL full-screen intent — ONLY when the caller passes
     *     fullScreen:true AND the device is LOCKED. Default is FALSE: the app
     *     must never launch itself over the keyguard (field report: "the
     *     mobile app as a whole shows on the lock screen, not just a
     *     notification" — the old unconditional full-screen intent made the
     *     whole activity appear ON the lock screen). The notification itself
     *     (heads-up banner + lock-screen content + tap-to-open) still fires.
     *   • tapping the notification opens the app.
     * Returns { ok, id, fullScreen }.
     */
    @PluginMethod
    public void notifyLockscreen(PluginCall call) {
        String title = call.getString("title");
        String body = call.getString("body");
        if (title == null || title.trim().isEmpty()) {
            call.reject("missing-title");
            return;
        }
        boolean wantFullScreen = call.getBoolean("fullScreen", false);
        try {
            // Channels must exist before the notification posts (no-op pre-O).
            try { ensureNotificationChannelsInternal(getContext()); } catch (Throwable ignored) { }

            Object rawId = call.getData() == null ? null : call.getData().opt("notificationId");
            int id = rawId instanceof Number
                ? ((Number) rawId).intValue()
                : (int) (System.currentTimeMillis() % 100000L);

            android.app.NotificationManager nm = (android.app.NotificationManager)
                getContext().getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) {
                call.reject("notification-manager-unavailable");
                return;
            }

            boolean callStyle = call.getBoolean("callStyle", false);
            String tag = call.getString("tag");
            String reservationId = (tag != null && tag.startsWith(BlastiFirebaseMessagingService.TURN_TAG_PREFIX))
                ? tag.substring(BlastiFirebaseMessagingService.TURN_TAG_PREFIX.length())
                : null;
            boolean inForeground = MainActivity.isAppForeground();

            androidx.core.app.NotificationCompat.Builder builder =
                new androidx.core.app.NotificationCompat.Builder(getContext(), LOCKSCREEN_CHANNEL_ID_V2)
                    .setSmallIcon(getContext().getApplicationInfo().icon)
                    .setContentTitle(title)
                    .setContentText(body == null ? "" : body)
                    .setStyle(new androidx.core.app.NotificationCompat.BigTextStyle()
                        .bigText(body == null ? "" : body))
                    .setVisibility(androidx.core.app.NotificationCompat.VISIBILITY_PUBLIC)
                    .setPriority(callStyle && !inForeground
                        ? androidx.core.app.NotificationCompat.PRIORITY_MAX
                        : androidx.core.app.NotificationCompat.PRIORITY_HIGH)
                    .setCategory(callStyle
                        ? androidx.core.app.NotificationCompat.CATEGORY_CALL
                        : androidx.core.app.NotificationCompat.CATEGORY_EVENT)
                    .setAutoCancel(true)
                    .setWhen(System.currentTimeMillis())
                    .setShowWhen(true)
                    .setColor(android.graphics.Color.parseColor("#10b981"))
                    .setVibrate(CALL_VIBRATION_PATTERN);

            if (callStyle) {
                savePendingTurnCall(getContext(), reservationId, call.getString("ticketNumber"), body, null);
            }

            android.content.Intent launch = getContext().getPackageManager()
                .getLaunchIntentForPackage(getContext().getPackageName());
            boolean locked = false;
            boolean fsiAllowed = hasFullScreenIntentPermission(getContext());
            try {
                Object kg = getContext().getSystemService(Context.KEYGUARD_SERVICE);
                if (kg instanceof android.app.KeyguardManager && ((android.app.KeyguardManager) kg).isKeyguardLocked()) {
                    locked = true;
                }
            } catch (Throwable ignored) { }
            try {
                Object pm = getContext().getSystemService(Context.POWER_SERVICE);
                if (!locked && pm instanceof android.os.PowerManager) {
                    android.os.PowerManager powerManager = (android.os.PowerManager) pm;
                    boolean interactive = android.os.Build.VERSION.SDK_INT >= 20
                        ? powerManager.isInteractive()
                        : powerManager.isScreenOn();
                    if (!interactive) locked = true;
                }
            } catch (Throwable ignored) { }
            boolean willLaunchFsi = wantFullScreen && locked && fsiAllowed;
            android.app.PendingIntent contentPi = null;
            if (launch != null) {
                launch.addFlags(android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP
                    | android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                if (callStyle) launch.putExtra("blastiFromTurnCall", true);
                contentPi = android.app.PendingIntent.getActivity(
                    getContext(), id, launch,
                    android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
                builder.setContentIntent(contentPi);

                if (willLaunchFsi && callStyle) {
                    try {
                        android.content.Intent callScreen = new android.content.Intent(
                            getContext(), BlastiTurnCallActivity.class);
                        callScreen.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK
                            | android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP);
                        callScreen.putExtra(BlastiTurnCallActivity.EXTRA_TITLE, title);
                        callScreen.putExtra(BlastiTurnCallActivity.EXTRA_BODY, body == null ? "" : body);
                        callScreen.putExtra(BlastiTurnCallActivity.EXTRA_TICKET,
                            call.getString("ticketNumber"));
                        String stopLabel = call.getString("stopLabel");
                        callScreen.putExtra(BlastiTurnCallActivity.EXTRA_STOP_LABEL,
                            stopLabel == null || stopLabel.trim().isEmpty()
                                ? "اسحب لإيقاف التنبيه / Slide to stop" : stopLabel);
                        callScreen.putExtra(BlastiTurnCallActivity.EXTRA_NOTIFICATION_ID, id);
                        if (tag != null) callScreen.putExtra(BlastiTurnCallActivity.EXTRA_NOTIFICATION_TAG, tag);
                        android.app.PendingIntent fullPi = android.app.PendingIntent.getActivity(
                            getContext(), id + 3, callScreen,
                            android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
                        builder.setFullScreenIntent(fullPi, true);
                        try {
                            Object pm = getContext().getSystemService(Context.POWER_SERVICE);
                            if (pm instanceof android.os.PowerManager) {
                                @SuppressWarnings("deprecation")
                                android.os.PowerManager.WakeLock wl = ((android.os.PowerManager) pm).newWakeLock(
                                    android.os.PowerManager.FULL_WAKE_LOCK | android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP | android.os.PowerManager.ON_AFTER_RELEASE,
                                    "blasti:turn-call-wake-js");
                                wl.acquire(5000L);
                            }
                        } catch (Throwable ignored) { }
                    } catch (Throwable t) {
                        Log.w(TAG, "turn-call FSI build failed — falling back to app launch", t);
                        android.app.PendingIntent fullPi = android.app.PendingIntent.getActivity(
                            getContext(), id + 1, launch,
                            android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
                        builder.setFullScreenIntent(fullPi, true);
                    }
                } else if (willLaunchFsi) {
                    android.app.PendingIntent fullPi = android.app.PendingIntent.getActivity(
                        getContext(), id + 1, launch,
                        android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
                    builder.setFullScreenIntent(fullPi, true);
                }
            }

            boolean usedCallStyle = false;
            try {
                Intent stopIntent = new Intent(getContext(), BlastiNotificationDismissReceiver.class);
                stopIntent.setAction(BlastiNotificationDismissReceiver.ACTION_STOP_TURN_ALERT);
                stopIntent.putExtra(BlastiNotificationDismissReceiver.EXTRA_NOTIFICATION_ID, id);
                if (tag != null && !tag.isEmpty()) {
                    stopIntent.putExtra(BlastiNotificationDismissReceiver.EXTRA_NOTIFICATION_TAG, tag);
                }
                android.app.PendingIntent stopPi = android.app.PendingIntent.getBroadcast(
                    getContext(), id + 2, stopIntent,
                    android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
                builder.setDeleteIntent(stopPi);

                if (callStyle && !willLaunchFsi && !inForeground && contentPi != null) {
                    try {
                        String ticketVal = call.getString("ticketNumber");
                        String callerLabel = (ticketVal != null && !ticketVal.trim().isEmpty())
                            ? title + " · " + ticketVal
                            : title;
                        androidx.core.app.Person caller = new androidx.core.app.Person.Builder()
                            .setName(callerLabel)
                            .setImportant(true)
                            .build();
                        builder.setStyle(androidx.core.app.NotificationCompat.CallStyle.forIncomingCall(
                            caller, stopPi, contentPi));
                        builder.setOngoing(true);
                        builder.setAutoCancel(false);
                        usedCallStyle = true;
                    } catch (Throwable ignored) {
                        usedCallStyle = false;
                    }
                }

                if (!usedCallStyle) {
                    String stopLabel = call.getString("stopLabel");
                    if (stopLabel == null || stopLabel.trim().isEmpty()) stopLabel = "إيقاف / Stop";
                    builder.addAction(
                        new androidx.core.app.NotificationCompat.Action.Builder(
                            0, stopLabel, stopPi).build());
                }
            } catch (Throwable t) {
                Log.w(TAG, "stop-action wiring failed", t);
            }

            android.app.Notification built = builder.build();
            // Floating heads-up call banner while unlocked + background/closed (or locked without FSI)
            if (callStyle && !willLaunchFsi && !inForeground) {
                built.flags |= android.app.Notification.FLAG_INSISTENT;
            }
            if (tag != null && !tag.isEmpty()) nm.notify(tag, id, built);
            else nm.notify(id, built);
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("id", id);
            result.put("fullScreen", willLaunchFsi);
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "notifyLockscreen failed", t);
            call.reject("notify-failed", t.getMessage());
        }
    }

    // ─── Pending turn-call handoff + Android 14+ FSI permission helpers (0.8.10) ──

    static void savePendingTurnCall(
        Context context, String reservationId, String ticketNumber, String agencyName, String counterName
    ) {
        if (context == null) return;
        try {
            context.getSharedPreferences(NATIVE_PREFS_FILE, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_PENDING_CALL_RES_ID, reservationId == null ? "" : reservationId)
                .putString(KEY_PENDING_CALL_TICKET, ticketNumber == null ? "" : ticketNumber)
                .putString(KEY_PENDING_CALL_AGENCY, agencyName == null ? "" : agencyName)
                .putString(KEY_PENDING_CALL_COUNTER, counterName == null ? "" : counterName)
                .putLong(KEY_PENDING_CALL_AT, System.currentTimeMillis())
                .apply();
        } catch (Throwable ignored) { }
    }

    static void clearPendingTurnCallInternal(Context context) {
        if (context == null) return;
        try {
            context.getSharedPreferences(NATIVE_PREFS_FILE, Context.MODE_PRIVATE)
                .edit()
                .remove(KEY_PENDING_CALL_RES_ID)
                .remove(KEY_PENDING_CALL_TICKET)
                .remove(KEY_PENDING_CALL_AGENCY)
                .remove(KEY_PENDING_CALL_COUNTER)
                .remove(KEY_PENDING_CALL_AT)
                .apply();
        } catch (Throwable ignored) { }
    }

    @PluginMethod
    public void getPendingTurnCall(PluginCall call) {
        try {
            SharedPreferences prefs = getContext().getSharedPreferences(NATIVE_PREFS_FILE, Context.MODE_PRIVATE);
            long at = prefs.getLong(KEY_PENDING_CALL_AT, 0L);
            if (at <= 0L) {
                JSObject empty = new JSObject();
                empty.put("at", 0L);
                call.resolve(empty);
                return;
            }
            JSObject result = new JSObject();
            String resId = prefs.getString(KEY_PENDING_CALL_RES_ID, "");
            result.put("reservationId", resId == null || resId.isEmpty() ? null : resId);
            result.put("ticketNumber", prefs.getString(KEY_PENDING_CALL_TICKET, ""));
            result.put("agencyName", prefs.getString(KEY_PENDING_CALL_AGENCY, ""));
            result.put("counterName", prefs.getString(KEY_PENDING_CALL_COUNTER, ""));
            result.put("at", at);
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "getPendingTurnCall failed", t);
            call.reject("pending-call-failed", t.getMessage());
        }
    }

    @PluginMethod
    public void clearPendingTurnCall(PluginCall call) {
        clearPendingTurnCallInternal(getContext());
        JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    /** Package-private check shared by BlastiFirebaseMessagingService & notifyLockscreen. */
    static boolean hasFullScreenIntentPermission(Context context) {
        if (context == null) return false;
        try {
            // Check whether USE_FULL_SCREEN_INTENT is even declared in this flavor's
            // merged manifest (absent on Google Play AAB by design).
            android.content.pm.PackageInfo pkgInfo = context.getPackageManager()
                .getPackageInfo(context.getPackageName(), android.content.pm.PackageManager.GET_PERMISSIONS);
            boolean declared = false;
            if (pkgInfo != null && pkgInfo.requestedPermissions != null) {
                for (String perm : pkgInfo.requestedPermissions) {
                    if ("android.permission.USE_FULL_SCREEN_INTENT".equals(perm)) {
                        declared = true;
                        break;
                    }
                }
            }
            if (!declared) return false;

            if (android.os.Build.VERSION.SDK_INT >= 34) {
                android.app.NotificationManager nm = (android.app.NotificationManager)
                    context.getSystemService(Context.NOTIFICATION_SERVICE);
                return nm != null && nm.canUseFullScreenIntent();
            }
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    @PluginMethod
    public void canUseFullScreenIntent(PluginCall call) {
        JSObject result = new JSObject();
        result.put("allowed", hasFullScreenIntentPermission(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void openFullScreenIntentSettings(PluginCall call) {
        JSObject result = new JSObject();
        try {
            if (android.os.Build.VERSION.SDK_INT >= 34) {
                Intent intent = new Intent(
                    android.provider.Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                    android.net.Uri.parse("package:" + getContext().getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                result.put("ok", true);
            } else {
                result.put("ok", false);
            }
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "openFullScreenIntentSettings failed", t);
            result.put("ok", false);
            call.resolve(result);
        }
    }

    // ─── Internals ──────────────────────────────────────────────────────────────

    private static boolean tryInitializeFirebase(Context context) {
        try {
            Class<?> firebaseAppClass = Class.forName("com.google.firebase.FirebaseApp");

            // getApps(context) → List<FirebaseApp>
            Method getApps = firebaseAppClass.getMethod("getApps", Context.class);
            List<?> apps = (List<?>) getApps.invoke(null, context);
            if (apps != null && !apps.isEmpty()) {
                Log.i(TAG, "Firebase default app present — FCM push available");
                return true;
            }

            // google-services.json was NOT compiled into this build. Install a
            // placeholder default app so getInstance() never throws. FCM token
            // requests against the placeholder fail asynchronously and surface
            // as the standard 'registrationError' push event in the web layer.
            Log.w(
                TAG,
                "google-services.json missing — installing placeholder Firebase app so push "
                    + "registration degrades gracefully instead of crashing the app. "
                    + "FCM push stays disabled until android/app/google-services.json is added."
            );

            Class<?> optionsClass = Class.forName("com.google.firebase.FirebaseOptions");
            Class<?> builderClass = Class.forName("com.google.firebase.FirebaseOptions$Builder");
            Object builder = builderClass.getDeclaredConstructor().newInstance();
            builder = builderClass
                .getMethod("setApplicationId", String.class)
                .invoke(builder, "1:000000000000:android:0000000000000000000000");
            builder = builderClass
                .getMethod("setApiKey", String.class)
                .invoke(builder, "BLASTI-FIREBASE-NOT-CONFIGURED");
            builder = builderClass
                .getMethod("setProjectId", String.class)
                .invoke(builder, "blasti-unconfigured");
            builder = builderClass
                .getMethod("setGcmSenderId", String.class)
                .invoke(builder, "000000000000");
            Object options = builderClass.getMethod("build").invoke(builder);

            Method initializeApp = firebaseAppClass.getMethod(
                "initializeApp",
                Context.class,
                optionsClass
            );
            Object app = initializeApp.invoke(null, context, options);
            return app != null;
        } catch (Throwable t) {
            // Firebase classes not on the classpath at all (push plugin absent?)
            // — nothing we can do natively; the web layer also guards its side.
            Log.w(TAG, "Firebase unavailable on the classpath — FCM push disabled", t);
            return false;
        }
    }

    // ═══ 0.6.92 — LAN pairing beacon (the phone ANNOUNCES itself) ══════════
    //
    // USER REPORT (0.6.91): the desktop Device Manager scan cannot detect the
    // active BLASTI app on phones linked to the same network — "تحقق من أن
    // تطبيق بلاستي في الوضع الجاهز في انتظار الاقتران يرسل إشارة لإعلان
    // وجوده". Root cause: through 0.6.91 the phone announced NOTHING at the
    // LAN layer. The desktop's multi-protocol scan LISTENS on UDP :3081 for
    // BLASTI beacons (the desktop shell broadcasts {service:'blasti-local'}
    // from apps/desktop/main.js startLanBeacon) — but the phone had no
    // counterpart announcer, so the scan could only ever see it through the
    // CLOUD registration, never on the wire.
    //
    // This beacon is the phone-side counterpart: while the app sits in the
    // ready / waiting-for-pairing state the web layer calls
    // startPairingBeacon({name, uid, appVersion}) and this plugin broadcasts
    //
    //   {"service":"blasti-phone","name":…,"uid":…,"status":"ready-for-pairing",
    //    "appVersion":…,"platform":"android","httpPort":0,"ts":…}
    //
    // every BEACON_INTERVAL_MS to the subnet broadcast address of every
    // active interface (+ the limited broadcast 255.255.255.255 fallback).
    // The desktop scanner's beacon listener (both cloud scanner.ts and the
    // desktop local-api discovery-scanner.js) accepts service 'blasti-phone'
    // since 0.6.92 and surfaces the phone as a BLASTI APP card with the
    // announcing device's IP.
    //
    // NATIVE ONLY (the WebView cannot send UDP), and NO SECRETS ride on the
    // beacon: display name, a short fingerprint and the version — never the
    // deviceToken (the kiosk pairing flow stays token-scoped over HTTP to
    // the desktop it explicitly registered with).
    //
    // Sending UDP broadcast needs NO extra permission (INTERNET is enough);
    // the multicast-lock permission only governs RECEIVING multicast, which
    // this plugin never does.

    /** UDP port the desktop scanners listen on (BEACON_UDP_PORT there). */
    private static final int BEACON_UDP_PORT = 3081;
    /** Broadcast cadence — ~4 packets land in the scanner's 6s listen window. */
    private static final long BEACON_INTERVAL_MS = 1500;
    /** The beacon payload the scanner accepts (matches UdpBeaconRecord). */
    private static final String BEACON_SERVICE = "blasti-phone";

    private volatile Thread beaconThread;
    private final AtomicBoolean beaconRunning = new AtomicBoolean(false);

    @PluginMethod
    public void startPairingBeacon(PluginCall call) {
        String name = call.getString("name");
        String uid = call.getString("uid");
        String appVersion = call.getString("appVersion");
        String status = call.getString("status");
        // 0.6.102 — WHICH BLASTI surface is announcing ('phone' | 'kiosk').
        // The manager's strict result filters separate PHONE WITH BLASTI APP
        // from PHONE/TABLET WITH BLASTI APP IN KIOSK MODE — without this the
        // scanner classified every phone beacon as a generic phone.
        String mode = call.getString("mode");
        if (name == null || name.trim().isEmpty()) name = "BLASTI App";
        if (status == null || status.trim().isEmpty()) status = "ready-for-pairing";
        if (mode == null || mode.trim().isEmpty()) mode = "phone";

        final String payloadName = name.trim();
        final String payloadUid = uid == null ? "" : uid.trim();
        final String payloadStatus = status.trim();
        final String payloadVersion = appVersion == null ? "" : appVersion.trim();
        final String payloadMode = mode.trim();

        // One beacon at a time — restart the loop when called again.
        stopBeaconLoop();
        beaconRunning.set(true);
        final String json = buildBeaconPayload(payloadName, payloadUid, payloadStatus, payloadVersion, payloadMode);
        Thread t = new Thread(() -> beaconLoop(json), "BLASTI-PairingBeacon");
        t.setDaemon(true);
        beaconThread = t;
        t.start();
        // 0.6.106 — the device-to-device receiver rides the SAME lifecycle:
        // announcing devices are reachable for a unicast pairing offer on :3082.
        startPairingOfferListener();

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("intervalMs", BEACON_INTERVAL_MS);
        res.put("port", BEACON_UDP_PORT);
        call.resolve(res);
    }

    @PluginMethod
    public void stopPairingBeacon(PluginCall call) {
        boolean wasRunning = stopBeaconLoop();
        // 0.6.106 — stop the unicast pairing-offer receiver with the beacon.
        stopPairingOfferListener();
        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("wasRunning", wasRunning);
        call.resolve(res);
    }

    /** Build the scanner-compatible beacon JSON (never throws). */
    private static String buildBeaconPayload(String name, String uid, String status, String appVersion, String mode) {
        JSONObject o = new JSONObject();
        try {
            o.put("service", BEACON_SERVICE);
            o.put("name", name);
            if (!uid.isEmpty()) o.put("uid", uid);
            o.put("status", status);
            if (!appVersion.isEmpty()) o.put("appVersion", appVersion);
            o.put("platform", "android");
            o.put("httpPort", 0);
            // 0.6.102 — the announcing surface rides the beacon so the
            // desktop Device Manager renders the strict result-filter
            // category (phone app vs kiosk mode).
            if (mode != null && !mode.isEmpty()) o.put("mode", mode);
            // 0.6.96 — the BLASTI app SHARES its device information on the
            // beacon (user requirement): self-announced type + platform + a
            // timestamp. The desktop Device Manager trusts these fields
            // instead of fingerprint-guessing the phone from its MAC.
            o.put("deviceType", "kiosk".equals(mode) ? "kiosk" : "phone");
            o.put("ts", System.currentTimeMillis());
        } catch (Throwable ignored) {
            // JSON building cannot realistically fail with these literal keys;
            // the loop re-checks for an empty payload anyway.
        }
        return o.toString();
    }

    /** True when the loop was actually running (used for the stop result). */
    private boolean stopBeaconLoop() {
        beaconRunning.set(false);
        Thread t = beaconThread;
        beaconThread = null;
        if (t != null) {
            t.interrupt();
            return true;
        }
        return false;
    }

    /**
     * Broadcast the payload to every active interface's broadcast address
     * (+255.255.255.255) forever until stopped. Transient failures (Wi-Fi
     * dropping, network switches, AP isolation) are swallowed per tick so the
     * loop resumes automatically when connectivity returns.
     */
    private void beaconLoop(String json) {
        byte[] data = json == null ? new byte[0] : json.getBytes();
        while (beaconRunning.get() && !Thread.currentThread().isInterrupted()) {
            DatagramSocket socket = null;
            try {
                List<InetAddress> targets = broadcastTargets();
                if (!targets.isEmpty()) {
                    socket = new DatagramSocket();
                    socket.setBroadcast(true);
                    for (InetAddress target : targets) {
                        if (!beaconRunning.get()) break;
                        try {
                            socket.send(new DatagramPacket(data, data.length, target, BEACON_UDP_PORT));
                        } catch (Throwable perTarget) {
                            // One dead interface must not silence the others.
                        }
                    }
                }
            } catch (Throwable loopErr) {
                // Socket creation failed (airplane mode, no networks) — retry
                // next tick; the beacon resumes when connectivity returns.
            } finally {
                if (socket != null) {
                    try { socket.close(); } catch (Throwable ignored) { }
                }
            }
            try {
                Thread.sleep(BEACON_INTERVAL_MS);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        beaconRunning.set(false);
    }

    /**
     * Collect the broadcast address of every up, non-loopback IPv4 interface
     * (Wifi + Ethernet) plus the limited-broadcast fallback. Deduplicated.
     */
    private static List<InetAddress> broadcastTargets() {
        Set<String> seen = new LinkedHashSet<>();
        List<InetAddress> targets = new ArrayList<>();
        try {
            List<NetworkInterface> nis = java.util.Collections.list(NetworkInterface.getNetworkInterfaces());
            for (NetworkInterface ni : nis) {
                try {
                    if (!ni.isUp() || ni.isLoopback() || ni.isPointToPoint()) continue;
                    for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                        InetAddress bc = ia == null ? null : ia.getBroadcast();
                        if (bc == null) continue;
                        String host = bc.getHostAddress();
                        if (host == null || seen.contains(host)) continue;
                        seen.add(host);
                        targets.add(bc);
                    }
                } catch (SocketException perIf) {
                    // Interface gone mid-iteration — skip it.
                }
            }
        } catch (Throwable ignored) { /* no interfaces — nothing to announce on */ }
        try {
            String limited = "255.255.255.255";
            if (!seen.contains(limited)) {
                seen.add(limited);
                targets.add(InetAddress.getByName(limited));
            }
        } catch (Throwable ignored) { /* name lookup cannot fail for a literal */ }
        return targets;
    }

    // ── 0.6.106 — DEVICE-TO-DEVICE PAIRING DELIVERY (the LAN half) ──────────
    //
    // USER QUESTION (0.6.106 report): "does pairing go device to device
    // through wifi/lan or cloud api server?" — the honest audit answer was:
    // DISCOVERY was LAN (UDP beacon + sweeps), but the pairing REQUEST for a
    // phone/tablet rode the CLOUD relay exclusively, because the phone ran
    // NO receiver a desktop could push to (the beacon above is send-only and
    // binds an ephemeral socket each tick). On a slow internet link that
    // relay + the 5s /device-status poll fallback made pairing feel
    // "extremely slow".
    //
    // THE FIX — the missing LAN half: while the beacon announces, this plugin
    // ALSO binds a persistent UDP listener on 3082 and waits for a UNICAST
    // datagram from the desktop:
    //
    //   {"type":"blasti-pairing-offer", "commandId":…, "fingerprint":…,
    //    "deviceToken":…, "agencyId":…, "agencyName":…, "managerIp":…,
    //    "managerPort":3080, "sentByName":…, …}
    //
    // On receipt the plugin (a) ACKs the sender with
    // {"type":"blasti-pairing-offer-ack","uid":…} so the desktop knows the
    // LAN delivery landed, and (b) notifies the WebView:
    //
    //   notifyListeners("blastiPairingOffer", { …offer fields… })
    //
    // The web layer (pairing-beacon.ts → device-kiosk / phone-pairing-agent)
    // then renders the Accept/Reject card INSTANTLY — no cloud round-trip —
    // and accepts DIRECTLY against http://<managerIp>:<managerPort>/…/accept-pairing.
    // The cloud relay stays as the fallback for networks with AP isolation.

    /** UDP port this device listens on for unicast pairing offers. */
    private static final int PAIRING_OFFER_UDP_PORT = 3082;

    private volatile Thread offerListenerThread;
    private final AtomicBoolean offerListenerRunning = new AtomicBoolean(false);

    /**
     * Start the unicast pairing-offer listener (idempotent — one listener at
     * a time). Runs while the pairing beacon runs: both share the same
     * lifecycle because a device that stops announcing has no reason to
     * accept pairings.
     */
    private void startPairingOfferListener() {
        if (offerListenerRunning.getAndSet(true)) return;
        Thread t = new Thread(this::pairingOfferListenerLoop, "BLASTI-PairingOfferListener");
        t.setDaemon(true);
        offerListenerThread = t;
        t.start();
    }

    /** True when the listener thread was actually running. */
    private boolean stopPairingOfferListener() {
        offerListenerRunning.set(false);
        Thread t = offerListenerThread;
        offerListenerThread = null;
        if (t != null) {
            t.interrupt();
            return true;
        }
        return false;
    }

    /**
     * Bind UDP :3082 and dispatch unicast pairing offers to the WebView.
     * Rebinds with a short backoff when the port is busy or the radio is
     * cycling (same resilience contract as the beacon loop). Every failure
     * is swallowed — the cloud relay fallback covers delivery.
     */
    private void pairingOfferListenerLoop() {
        while (offerListenerRunning.get() && !Thread.currentThread().isInterrupted()) {
            DatagramSocket socket = null;
            try {
                socket = new DatagramSocket(PAIRING_OFFER_UDP_PORT);
                socket.setBroadcast(false);
                byte[] buf = new byte[4096];
                while (offerListenerRunning.get() && !Thread.currentThread().isInterrupted()) {
                    DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                    // receive() blocks until a datagram or the interrupt closes the socket.
                    socket.receive(pkt);
                    String json;
                    try {
                        json = new String(pkt.getData(), pkt.getOffset(), pkt.getLength(), "UTF-8").trim();
                    } catch (Throwable parseErr) { continue; }
                    if (json.isEmpty() || json.length() > 4096) continue;
                    JSONObject offer;
                    try { offer = new JSONObject(json); } catch (Throwable bad) { continue; }
                    if (!"blasti-pairing-offer".equals(offer.optString("type", ""))) continue;
                    // ACK the sender FIRST (best-effort) — the desktop's
                    // sendPairingOfferUdp resolves "delivered" on this ack.
                    try {
                        JSONObject ack = new JSONObject();
                        ack.put("type", "blasti-pairing-offer-ack");
                        ack.put("uid", offer.optString("fingerprint", ""));
                        ack.put("commandId", offer.optString("commandId", ""));
                        byte[] ackData = ack.toString().getBytes("UTF-8");
                        DatagramPacket ackPkt = new DatagramPacket(
                                ackData, ackData.length, pkt.getAddress(), pkt.getPort());
                        socket.send(ackPkt);
                    } catch (Throwable ackErr) { /* ack is best-effort */ }
                    // Bridge the offer into the WebView (event name consumed
                    // by pairing-beacon.ts onLanPairingOffer).
                    try {
                        JSObject evt = new JSObject();
                        evt.put("json", json);
                        notifyListeners("blastiPairingOffer", evt);
                    } catch (Throwable evtErr) { /* webview may be gone */ }
                }
            } catch (Throwable loopErr) {
                // Bind failure (port busy / airplane mode) — back off and retry
                // while the pairing-ready state keeps this listener alive.
            } finally {
                if (socket != null && !socket.isClosed()) {
                    try { socket.close(); } catch (Throwable ignored) { }
                }
            }
            if (!offerListenerRunning.get() || Thread.currentThread().isInterrupted()) break;
            try {
                Thread.sleep(2000);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        offerListenerRunning.set(false);
    }
}
