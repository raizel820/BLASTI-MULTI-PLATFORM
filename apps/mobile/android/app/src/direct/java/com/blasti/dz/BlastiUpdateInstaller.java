package com.blasti.dz;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * BLASTI Update Installer — the SERVER-DELIVERED app-update engine
 * (0.7.05 — Google Play policy: CODE-LEVEL exclusion from the Play AAB).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * This class lives ONLY in the `direct` Gradle flavor source set
 * (app/src/direct/java/…). The `play` flavor (Google Play AAB) does not
 * compile it at all — the class, the DownloadManager plumbing, the package
 * installer intents, the REQUEST_INSTALL_PACKAGES permission ladder and the
 * binary-delta (BLSTDLT1) patcher are ABSENT from the Play bundle, not
 * merely disabled at runtime. The permission itself is declared only in
 * app/src/direct/AndroidManifest.xml, so the Play AAB's merged manifest
 * never carries REQUEST_INSTALL_PACKAGES (which is what triggered Google's
 * "permitted functions / why do you need this permission" declaration
 * questionnaire on the 0.7.0x uploads).
 *
 * The web layer talks to this plugin by name ("BlastiUpdateInstaller") —
 * see apps/web/src/store/use-app-update-store.ts (plugin() selector). On the
 * play edition the web-side update modules are replaced by tiny stubs at
 * build time (next.config.ts PLAY_EDITION_ALIASES), so nothing in the Play
 * bundle ever calls into the missing plugin.
 *
 * Everything here was moved verbatim out of BlastiNativeStatus (0.6.x) with
 * two exceptions: the shared SharedPreferences file ("blasti-update") and
 * the staged APK name ("blasti-update.apk") MUST stay byte-identical with
 * BlastiNativeStatus's diagnostics/cleanup reads (getDiagnostics reports the
 * pending APK; clearWebviewData deletes it + the ladder state), so older
 * and newer builds keep cleaning up after each other.
 *
 * History of the tricky parts (kept verbatim from the 0.6.x class):
 *   • 0.6.17 install-loop fix — the escalation ladder below makes the
 *     "Install unknown apps" bounce structurally impossible.
 *   • 0.6.18 apk-not-found fix — deterministic fallback path for the staged
 *     APK (DownloadManager hides COLUMN_LOCAL_FILENAME on API 24+).
 *   • 0.6.30 delta updates — BLSTDLT1 binary patches applied onto the
 *     installed base APK (format contract: packages/binary-delta/index.js).
 */
@CapacitorPlugin(name = "BlastiUpdateInstaller")
public class BlastiUpdateInstaller extends Plugin {

    private static final String TAG = "BLASTI";

    /** Fixed file name for downloaded update APKs (external files /Download). */
    private static final String UPDATE_APK_NAME = "blasti-update.apk";

    /** DownloadManager id of the running/last update APK download. */
    private volatile long lastUpdateDownloadId = 0;

    /**
     * DOWNLOAD ENGINE (0.7.20) — governor session of the RUNNING delta/full
     * download. One session id per update operation: the cloud fair-share
     * engine keys its bandwidth shares on (client IP, X-Blasti-Dl-Session),
     * so the parallel Range parts and multi-hop fetches of THIS update count
     * as ONE user instead of N racing connections.
     */
    private volatile String activeDeltaSession = "";

    /** Prefs file holding the pending-install ladder state (SHARED with BlastiNativeStatus diagnostics/cleanup — do not rename). */
    private static final String UPDATE_PREFS = "blasti-update";
    /** Absolute path of the APK waiting for its post-settings resume launch. */
    private static final String KEY_PENDING_APK = "pendingInstallApkPath";
    /** How many times the gate has opened the settings screen for this APK. */
    private static final String KEY_SETTINGS_OPENS = "installSettingsOpens";
    /**
     * 0.7.21 — INTEGRITY GATE state: the sha256 (+ size) the /check manifest
     * published for the target APK. Persisted by downloadUpdate (DownloadManager
     * path) and installDeltaUpdate (rebuilt-APK path) and re-verified by
     * installUpdate / handleOnResume BEFORE any installer intent fires, so a
     * corrupted or truncated download fails FAST with a clear reason instead of
     * reaching the system package installer and dying with an opaque
     * "App not installed" (the signature check still backstops this).
     */
    private static final String KEY_PENDING_APK_SHA = "pendingInstallApkSha256";
    private static final String KEY_PENDING_APK_SIZE = "pendingInstallApkSize";

    // ─── Update-install permission ladder state (0.6.17 install-loop fix) ────
    // Field report (Xiaomi / Android 16): after the proactive gate opens the
    // "Install unknown apps" screen and the user enables the toggle (or it
    // was ALREADY enabled), returning to the app resumed NOTHING — and every
    // further "Install now" tap bounced back to the same settings screen
    // forever, because canRequestPackageInstalls() kept answering false on
    // that build. The ladder below makes the loop STRUCTURALLY impossible:
    //
    //   tap 1 → gate fails → open settings ONCE (state saved)
    //   resume → permission granted? → auto-launch the installer
    //   tap 2 → gate STILL fails → NEVER open settings again; fire the
    //           ACTION_VIEW installer intent directly. The system installer
    //           runs its own inline grant flow whose SETTINGS button returns
    //           to the INSTALLER (not to our app) and the install continues
    //           automatically — the self-resuming path stock Android has
    //           always had.

    private SharedPreferences updatePrefs() {
        return getContext().getSharedPreferences(UPDATE_PREFS, Context.MODE_PRIVATE);
    }

    private boolean canRequestInstalls() {
        if (android.os.Build.VERSION.SDK_INT < 26) return true;
        try {
            return getContext().getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) {
            return false;
        }
    }

    /**
     * Launch the system package installer for the given APK. Returns true
     * when startActivity did not throw (the installer — or its inline
     * grant flow — is now on screen).
     */
    private static boolean launchInstaller(Context ctx, String filePath) {
        try {
            java.io.File apk = new java.io.File(filePath);
            if (!apk.exists()) return false;
            android.net.Uri apkUri = androidx.core.content.FileProvider.getUriForFile(
                ctx, ctx.getPackageName() + ".fileprovider", apk);
            android.content.Intent intent = new android.content.Intent(android.content.Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                | android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "launchInstaller failed", t);
            return false;
        }
    }

    private void clearPendingInstallState() {
        try {
            updatePrefs().edit()
                .remove(KEY_PENDING_APK)
                .remove(KEY_SETTINGS_OPENS)
                .remove(KEY_PENDING_APK_SHA)
                .remove(KEY_PENDING_APK_SIZE)
                .apply();
        } catch (Throwable ignored) { }
    }

    /**
     * 0.7.21 — verify a staged APK against the integrity metadata the cloud
     * published. Best-effort BY DESIGN: absent/short metadata (an older server
     * or a legacy web layer) never blocks an install, but metadata that EXISTS
     * and MISMATCHES is a hard, self-cleaning failure — the staged file is
     * deleted and the caller reports integrity-failed. Returns the failure
     * word ("" = verified / nothing to check).
     */
    private String stagedApkIntegrityFailure(java.io.File apk, String expectSha, long expectSize) {
        try {
            if (expectSha == null) expectSha = "";
            expectSha = expectSha.trim();
            boolean hasSha = expectSha.length() >= 16;
            boolean hasSize = expectSize > 0;
            if (!hasSha && !hasSize) return "";
            if (hasSize && apk.length() != expectSize) {
                return "integrity-size-mismatch (staged " + apk.length() + "B, manifest " + expectSize + "B)";
            }
            if (hasSha && !sha256Matches(apk, expectSha)) {
                return "integrity-sha256-mismatch";
            }
            return "";
        } catch (Throwable t) {
            // A verification crash must never brick the update path — fall
            // through to the installer (the OS signature check still applies).
            return "";
        }
    }

    /**
     * Plugin lifecycle hook — THE resume half of the install-loop fix.
     * Fires when the user comes back from the "Install unknown apps"
     * settings screen (or from a cancelled installer): if a downloaded APK
     * is waiting and the permission is NOW granted, the installer launches
     * itself — the user must NOT have to find and tap "Install now" again
     * ("after enabling it … nothing happens"). If the permission is still
     * NOT granted we deliberately do nothing here (no settings re-open —
     * that was the loop); the next explicit install tap escalates instead.
     */
    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        try {
            SharedPreferences resumePrefs = updatePrefs();
            String pending = resumePrefs.getString(KEY_PENDING_APK, null);
            if (pending == null || pending.isEmpty()) return;
            java.io.File pendingApk = new java.io.File(pending);
            if (!pendingApk.exists()) {
                clearPendingInstallState();
                return;
            }
            // 0.7.21 — the resume auto-launch respects the SAME integrity gate
            // as installUpdate: metadata that exists and mismatches deletes the
            // staged file and drops the pending state (the user re-downloads
            // from the dialog instead of bouncing into a doomed installer).
            String resumeFail = stagedApkIntegrityFailure(pendingApk,
                resumePrefs.getString(KEY_PENDING_APK_SHA, null),
                resumePrefs.getLong(KEY_PENDING_APK_SIZE, 0));
            if (!resumeFail.isEmpty()) {
                Log.w(TAG, "[delta] resume staged apk FAILED integrity (" + resumeFail + ") — discarded");
                try { pendingApk.delete(); } catch (Throwable ignored) { }
                clearPendingInstallState();
                return;
            }
            if (canRequestInstalls()) {
                Context ctx = getContext();
                if (launchInstaller(ctx, pending)) {
                    clearPendingInstallState();
                    Log.i(TAG, "Resumed pending update install after settings grant");
                }
            }
            // else: leave the pending state — the next installUpdate tap
            // takes the escalation branch (installer fired directly).
        } catch (Throwable t) {
            Log.w(TAG, "handleOnResume install-resume failed", t);
        }
    }

    // ─── Plugin Methods (callable from the web app — direct edition only) ────

    /**
     * Enqueue the update APK in the system DownloadManager (handles progress,
     * retries and a notification; honours the app's cleartext policy for the
     * VPS). Resolves { downloadId } — poll getDownloadProgress with it.
     */
    @PluginMethod
    public void downloadUpdate(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("missing-url");
            return;
        }
        try {
            android.app.DownloadManager dm = (android.app.DownloadManager)
                getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) {
                call.reject("download-manager-unavailable");
                return;
            }
            // One update APK at a time: drop the previous entry + file so the
            // DownloadManager never "renames" to blasti-update-1.apk.
            if (lastUpdateDownloadId > 0) {
                try { dm.remove(lastUpdateDownloadId); } catch (Throwable ignored) { }
                lastUpdateDownloadId = 0;
            }
            // A fresh download also resets the install-permission ladder —
            // the new APK gets its own first-bounce → resume → escalate cycle.
            clearPendingInstallState();
            try {
                java.io.File old = new java.io.File(getContext().getExternalFilesDir(
                    android.os.Environment.DIRECTORY_DOWNLOADS), UPDATE_APK_NAME);
                if (old.exists()) old.delete();
            } catch (Throwable ignored) { }

            android.app.DownloadManager.Request req = new android.app.DownloadManager.Request(android.net.Uri.parse(url.trim()));
            String version = call.getString("version");
            req.setTitle("BLASTI " + (version == null ? "" : version).trim());
            req.setDescription("BLASTI app update");
            req.setMimeType("application/vnd.android.package-archive");
            req.setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalFilesDir(getContext(),
                android.os.Environment.DIRECTORY_DOWNLOADS, UPDATE_APK_NAME);
            // 0.7.21 — remember the /check manifest's integrity metadata so
            // installUpdate (and the resume auto-launch) can verify the staged
            // APK BEFORE the installer intent fires. Best-effort: absent
            // metadata keeps today's behaviour (OS signature check backstops).
            try {
                String manifestSha = call.getString("fileHash");
                long manifestSize = call.getData() == null ? 0 : call.getData().optLong("fileSize", 0);
                android.content.SharedPreferences eprefs = updatePrefs();
                if (manifestSha != null && manifestSha.trim().length() >= 16) {
                    eprefs.edit().putString(KEY_PENDING_APK_SHA, manifestSha.trim()).apply();
                }
                if (manifestSize > 0) {
                    eprefs.edit().putLong(KEY_PENDING_APK_SIZE, manifestSize).apply();
                }
            } catch (Throwable ignored) { }
            // DOWNLOAD ENGINE (0.7.20) — the full-APK download joins ONE
            // governor session so the cloud counts it as one user (same
            // policy as the patch path and the desktop updater).
            try {
                String dlSession = "apk-" + Long.toString(System.currentTimeMillis(), 36)
                    + "-" + Integer.toHexString(new java.security.SecureRandom().nextInt());
                req.addRequestHeader("X-Blasti-Dl-Session", dlSession);
            } catch (Throwable ignored) { }
            long id = dm.enqueue(req);
            lastUpdateDownloadId = id;
            JSObject result = new JSObject();
            result.put("downloadId", id);
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "downloadUpdate failed", t);
            call.reject("download-failed", t.getMessage());
        }
    }

    /**
     * Poll download status: { status: pending|running|paused|successful|failed,
     * bytesSoFar, totalBytes, percent, localUri, reason }.
     */
    @PluginMethod
    public void getDownloadProgress(PluginCall call) {
        Object raw = call.getData() == null ? null : call.getData().opt("downloadId");
        long id = raw instanceof Number ? ((Number) raw).longValue() : -1;
        JSObject result = new JSObject();
        if (id <= 0) {
            result.put("status", "unknown");
            call.resolve(result);
            return;
        }
        try {
            android.app.DownloadManager dm = (android.app.DownloadManager)
                getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            android.database.Cursor cur = dm.query(
                new android.app.DownloadManager.Query().setFilterById(id));
            if (cur != null && cur.moveToFirst()) {
                int status = cur.getInt(
                    cur.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_STATUS));
                int bytes = cur.getInt(cur.getColumnIndexOrThrow(
                    android.app.DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                int total = cur.getInt(cur.getColumnIndexOrThrow(
                    android.app.DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                String localUri = "";
                try {
                    localUri = cur.getString(cur.getColumnIndexOrThrow(
                        android.app.DownloadManager.COLUMN_LOCAL_URI));
                } catch (Throwable ignored) { }
                int reason = 0;
                try {
                    reason = cur.getInt(cur.getColumnIndexOrThrow(
                        android.app.DownloadManager.COLUMN_REASON));
                } catch (Throwable ignored) { }
                String statusStr;
                switch (status) {
                    case android.app.DownloadManager.STATUS_SUCCESSFUL: statusStr = "successful"; break;
                    case android.app.DownloadManager.STATUS_FAILED:      statusStr = "failed"; break;
                    case android.app.DownloadManager.STATUS_PAUSED:      statusStr = "paused"; break;
                    case android.app.DownloadManager.STATUS_PENDING:     statusStr = "pending"; break;
                    case android.app.DownloadManager.STATUS_RUNNING:     statusStr = "running"; break;
                    default:                                             statusStr = "unknown";
                }
                int percent = total > 0 ? Math.min(100, (int) Math.round(bytes * 100.0 / total)) : 0;
                result.put("status", statusStr);
                result.put("bytesSoFar", bytes);
                result.put("totalBytes", Math.max(total, 0));
                result.put("percent", percent);
                result.put("localUri", localUri == null ? "" : localUri);
                result.put("reason", reason);
            } else {
                result.put("status", "unknown");
            }
            if (cur != null) cur.close();
        } catch (Throwable t) {
            Log.w(TAG, "getDownloadProgress failed", t);
            result.put("status", "unknown");
        }
        call.resolve(result);
    }

    /**
     * Open the downloaded APK in the system package installer. Needs the
     * REQUEST_INSTALL_PACKAGES permission (declared ONLY in the direct
     * flavor's manifest); on first use Android 8+ shows its own
     * "allow from this source" screen — when that blocks us we open the
     * settings screen and reject with needs-install-permission so the web
     * layer can guide the user.
     */
    @PluginMethod
    public void installUpdate(PluginCall call) {
        Object raw = call.getData() == null ? null : call.getData().opt("downloadId");
        long id = raw instanceof Number ? ((Number) raw).longValue() : -1;
        String filePath = call.getString("filePath");
        try {
            // 0.6.18 root-cause fix (field log: 5× {"message":"apk-not-found"}
            // after every download): the web layer used to call installUpdate({})
            // with NO downloadId → the query below ran with id=-1 → zero rows →
            // reject BEFORE the 0.6.17 permission ladder was ever reached.
            // Recover the id this process enqueued (downloadUpdate remembers it).
            if (id <= 0 && lastUpdateDownloadId > 0) {
                id = lastUpdateDownloadId;
            }
            if (filePath == null || filePath.trim().isEmpty()) {
                android.app.DownloadManager dm = (android.app.DownloadManager)
                    getContext().getSystemService(Context.DOWNLOAD_SERVICE);
                android.database.Cursor cur = dm.query(
                    new android.app.DownloadManager.Query().setFilterById(id));
                if (cur != null && cur.moveToFirst()) {
                    try {
                        String direct = cur.getString(cur.getColumnIndexOrThrow(
                            android.app.DownloadManager.COLUMN_LOCAL_FILENAME));
                        if (direct != null && !direct.isEmpty()) {
                            filePath = direct;
                        }
                    } catch (Throwable ignored) { }
                    if (filePath == null || filePath.isEmpty()) {
                        String uriStr = cur.getString(cur.getColumnIndexOrThrow(
                            android.app.DownloadManager.COLUMN_LOCAL_URI));
                        if (uriStr != null && uriStr.startsWith("file:")) {
                            filePath = android.net.Uri.parse(uriStr).getPath();
                        }
                    }
                }
                if (cur != null) cur.close();
            }
            // 0.6.18 deterministic fallback — the FINAL answer before
            // "apk-not-found": downloadUpdate always writes the APK to THIS
            // plugin-owned destination (setDestinationInExternalFilesDir above),
            // so the file is here whenever a download completed, regardless of
            // whether the caller passed a downloadId and regardless of
            // DownloadManager hiding COLUMN_LOCAL_FILENAME (API 24+) or
            // returning a content:// LOCAL_URI. With a file in hand the whole
            // 0.6.17 permission ladder below is now actually reachable.
            if (filePath == null || filePath.trim().isEmpty()) {
                try {
                    java.io.File fixed = new java.io.File(getContext().getExternalFilesDir(
                        android.os.Environment.DIRECTORY_DOWNLOADS), UPDATE_APK_NAME);
                    if (fixed.exists()) filePath = fixed.getAbsolutePath();
                } catch (Throwable ignored) { }
            }
            if (filePath == null || filePath.isEmpty()) {
                call.reject("apk-not-found");
                return;
            }
            java.io.File apk = new java.io.File(filePath);
            if (!apk.exists()) {
                call.reject("apk-not-found");
                return;
            }

            // ── 0.7.21 INTEGRITY GATE (BEFORE the permission ladder) ──────────
            // The staged APK is verified against the sha256 (+ size) the /check
            // manifest published — from the caller's arguments when the web
            // layer passes them, else from what downloadUpdate/installDeltaUpdate
            // persisted. A corrupted/truncated download is deleted + reported as
            // integrity-failed INSTEAD of reaching the system installer, where it
            // used to die as an opaque "App not installed". Absent metadata (old
            // server / legacy caller) keeps today's behaviour — the package
            // manager's signature check remains the hard backstop.
            String gateSha = call.getString("fileHash");
            long gateSize = call.getData() == null ? 0 : call.getData().optLong("fileSize", 0);
            SharedPreferences gatePrefs = updatePrefs();
            if (gateSha == null || gateSha.trim().length() < 16) {
                gateSha = gatePrefs.getString(KEY_PENDING_APK_SHA, null);
            }
            if (gateSize <= 0) {
                gateSize = gatePrefs.getLong(KEY_PENDING_APK_SIZE, 0);
            }
            String integrityFail = stagedApkIntegrityFailure(apk, gateSha, gateSize);
            if (!integrityFail.isEmpty()) {
                Log.w(TAG, "[update] staged apk FAILED integrity (" + integrityFail + ") — deleted, re-download required");
                try { apk.delete(); } catch (Throwable ignored) { }
                clearPendingInstallState();
                call.reject("integrity-failed", integrityFail);
                return;
            }
            android.net.Uri apkUri = androidx.core.content.FileProvider.getUriForFile(
                getContext(), getContext().getPackageName() + ".fileprovider", apk);

            // ── PROACTIVE install-permission gate with an ESCALATION LADDER
            // (0.6.17 install-loop fix — field report: "after enabling it or
            // it was already enabled, nothing happens; it keeps redirecting
            // me to it again without installing the update").
            //
            //   tap 1: permission missing → open the grant screen ONCE and
            //          remember the pending APK (handleOnResume finishes the
            //          job the moment the user returns with the toggle on).
            //   tap 2+: if the check STILL fails (MIUI/HyperOS builds where
            //          canRequestPackageInstalls() stays false even with the
            //          toggle on), NEVER open the settings screen again —
            //          fire the installer intent directly. The system
            //          installer's own inline grant flow returns to the
            //          INSTALLER and continues automatically, so this cannot
            //          loop. A throw here rejects install-failed (no more
            //          settings bounce).
            if (android.os.Build.VERSION.SDK_INT >= 26 && !canRequestInstalls()) {
                SharedPreferences prefs = updatePrefs();
                int opens = prefs.getInt(KEY_SETTINGS_OPENS, 0);
                if (opens < 1) {
                    // First bounce: drive the user to the grant screen.
                    try {
                        prefs.edit()
                            .putString(KEY_PENDING_APK, apk.getAbsolutePath())
                            .putInt(KEY_SETTINGS_OPENS, 1)
                            .apply();
                    } catch (Throwable ignored) { }
                    openInstallPermissionSettingsInternal();
                    call.reject("needs-install-permission",
                        "Install-from-this-source permission not granted — settings screen opened");
                    return;
                }
                // Second attempt: escalate straight to the installer (the
                // system runs its own self-resuming grant flow from here).
                boolean launched = launchInstaller(getContext(), apk.getAbsolutePath());
                clearPendingInstallState();
                if (launched) {
                    JSObject okResult = new JSObject();
                    okResult.put("ok", true);
                    okResult.put("escalated", true);
                    call.resolve(okResult);
                } else {
                    call.reject("install-failed",
                        "Installer could not be launched and the permission is still ungranted");
                }
                return;
            }

            // Permission granted (or SDK < 26): launch the installer normally.
            clearPendingInstallState();
            android.content.Intent intent = new android.content.Intent(android.content.Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                | android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getContext().startActivity(intent);
            } catch (Throwable act) {
                if (android.os.Build.VERSION.SDK_INT >= 26) {
                    openInstallPermissionSettingsInternal();
                }
                call.reject("needs-install-permission", act.getMessage());
                return;
            }
            JSObject result = new JSObject();
            result.put("ok", true);
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "installUpdate failed", t);
            call.reject("install-failed", t.getMessage());
        }
    }

    // ─── DELTA UPDATES (0.6.30) — differential APK patches ──────────────────

    /**
     * DELTA UPDATES (0.6.30): instead of downloading the FULL APK for every
     * release, the cloud serves a chain of binary-delta patches (BLSTDLT1
     * format — see packages/binary-delta/index.js for the canonical writer).
     * This method:
     *   1. reads the INSTALLED base APK (getApplicationInfo().sourceDir),
     *   2. downloads every hop patch to cache + verifies its sha256,
     *   3. applies the chain in order (each hop's header.fromSha256 must
     *      match the file it applies to), producing the target APK,
     *   4. verifies the FINAL sha256 and stages the result as
     *      DOWNLOADS/blasti-update.apk — the existing installUpdate flow
     *      installs it (filePath branch).
     * Resolves { ok, apkPath } or rejects ("base-apk-unreadable",
     * "delta-download-failed", "delta-verify-failed", "delta-apply-failed").
     * Any failure leaves the installed app untouched — the web layer falls
     * back to the full-APK DownloadManager path.
     */
    @PluginMethod
    public void installDeltaUpdate(PluginCall call) {
        com.getcapacitor.JSArray deltas = call.getArray("deltas");
        String finalSha256 = call.getString("finalSha256");
        if (deltas == null || deltas.length() == 0) {
            call.reject("no-deltas");
            return;
        }
        // DOWNLOAD ENGINE (0.7.20) — one governor session for this whole
        // update operation (patch fetches ride it; see downloadPatchOptimized).
        final String dlSession = "apk-" + Long.toString(System.currentTimeMillis(), 36)
            + "-" + Integer.toHexString(new java.security.SecureRandom().nextInt());
        activeDeltaSession = dlSession;
        try {
            String baseApkPath = getContext().getApplicationInfo() != null
                ? getContext().getApplicationInfo().sourceDir : null;
            if (baseApkPath == null || baseApkPath.isEmpty()) {
                call.reject("base-apk-unreadable");
                return;
            }
            java.io.File baseApk = new java.io.File(baseApkPath);
            if (!baseApk.exists() || !baseApk.canRead()) {
                call.reject("base-apk-unreadable");
                return;
            }
            Log.i(TAG, "[delta] base apk: " + baseApkPath + " (" + baseApk.length() + " bytes)");

            java.io.File cacheDir = new java.io.File(getContext().getCacheDir(), "delta-updates");
            if (!cacheDir.exists()) cacheDir.mkdirs();
            int hopCount = deltas.length();

            // ── 1) FETCH phase — patches of ALL hops, parallel (0.7.20) ──────
            // The old loop downloaded hop i, applied it, THEN downloaded hop
            // i+1: total time = Σ(hop) with every hop re-entering TCP
            // slow-start on its own single connection — the exact "delta
            // updates are far slower than the full APK" field complaint.
            // Patches are byte-independent until applied, so every patch now
            // fetches CONCURRENTLY (bounded pool of 4) through the parallel
            // ranged downloader; apply order below is unchanged and every
            // patch is still sha-verified before it touches anything.
            java.io.File[] patches = new java.io.File[hopCount];
            if (hopCount == 1) {
                org.json.JSONObject hop = deltas.getJSONObject(0);
                String url = hop.optString("url", "");
                if (url.isEmpty()) { call.reject("delta-download-failed", "hop 0: missing url"); return; }
                java.io.File patch = new java.io.File(cacheDir, "hop-0-" + System.currentTimeMillis() + ".patch");
                try {
                    downloadToFile(url, patch);
                } catch (Throwable t) {
                    Log.w(TAG, "[delta] hop 0 download failed", t);
                    call.reject("delta-download-failed", "hop 0: " + t.getMessage());
                    return;
                }
                patches[0] = patch;
            } else {
                java.util.concurrent.ExecutorService fetchPool =
                    java.util.concurrent.Executors.newFixedThreadPool(Math.min(4, hopCount));
                java.util.concurrent.atomic.AtomicReference<Throwable> firstFailure =
                    new java.util.concurrent.atomic.AtomicReference<>(null);
                java.util.List<java.util.concurrent.Future<?>> fetches = new java.util.ArrayList<>();
                for (int i = 0; i < hopCount; i++) {
                    final int idx = i;
                    final java.io.File patch = new java.io.File(cacheDir, "hop-" + i + "-" + System.currentTimeMillis() + ".patch");
                    fetches.add(fetchPool.submit(() -> {
                        try {
                            org.json.JSONObject hop = deltas.getJSONObject(idx);
                            String url = hop.optString("url", "");
                            if (url.isEmpty()) throw new Exception("hop " + idx + ": missing url");
                            downloadToFile(url, patch);
                            patches[idx] = patch;
                        } catch (Throwable t) {
                            firstFailure.compareAndSet(null, t);
                        }
                    }));
                }
                for (java.util.concurrent.Future<?> f : fetches) {
                    try {
                        f.get(180, java.util.concurrent.TimeUnit.SECONDS);
                    } catch (java.util.concurrent.TimeoutException te) {
                        firstFailure.compareAndSet(null, te);
                    } catch (java.util.concurrent.ExecutionException ee) {
                        firstFailure.compareAndSet(null, ee.getCause() != null ? ee.getCause() : ee);
                    }
                }
                fetchPool.shutdownNow();
                Throwable fetchFail = firstFailure.get();
                if (fetchFail != null) {
                    for (java.io.File p : patches) { if (p != null) { try { p.delete(); } catch (Throwable ignored) { } } }
                    Log.w(TAG, "[delta] parallel hop fetch failed", fetchFail);
                    call.reject("delta-download-failed", String.valueOf(fetchFail.getMessage()));
                    return;
                }
            }

            // ── 2) APPLY phase — sequential, semantics + messages unchanged ──
            java.io.File current = baseApk;
            for (int i = 0; i < hopCount; i++) {
                org.json.JSONObject hop = deltas.getJSONObject(i);
                String sha256 = hop.optString("sha256", "");
                String fromV = hop.optString("fromVersion", "");
                String toV = hop.optString("toVersion", "");
                if (patches[i] == null || !patches[i].exists()) {
                    call.reject("delta-download-failed", "hop " + i + ": patch missing after fetch");
                    return;
                }
                if (!sha256.isEmpty() && !sha256Matches(patches[i], sha256)) {
                    patches[i].delete();
                    call.reject("delta-verify-failed", "hop " + i + " (" + fromV + "→" + toV + "): patch sha256 mismatch");
                    return;
                }

                // Apply the patch onto the CURRENT apk file.
                java.io.File out = new java.io.File(cacheDir, "apk-" + (i + 1) + "-" + System.currentTimeMillis() + ".apk");
                try {
                    applyBinaryDelta(current, patches[i], out);
                } catch (Throwable t) {
                    Log.w(TAG, "[delta] hop " + i + " apply failed", t);
                    patches[i].delete();
                    call.reject("delta-apply-failed", "hop " + i + " (" + fromV + "→" + toV + "): " + t.getMessage());
                    return;
                }
                patches[i].delete();
                if (i > 0 && current != baseApk) current.delete();
                current = out;
                Log.i(TAG, "[delta] hop " + i + " applied (" + fromV + "→" + toV + ") → " + out.length() + " bytes");
            }

            // 3) Final integrity gate — the target APK sha256 from /check.
            if (finalSha256 != null && finalSha256.length() >= 16 && !sha256Matches(current, finalSha256)) {
                current.delete();
                call.reject("delta-verify-failed", "final apk sha256 mismatch");
                return;
            }

            // 4) Stage as the SAME path installUpdate() knows ("filePath" arg
            //    or the deterministic fallback) — same layout as a DownloadManager
            //    download so the permission ladder + resume flow work unchanged.
            java.io.File staged = new java.io.File(
                getContext().getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS), UPDATE_APK_NAME);
            if (staged.exists()) staged.delete();
            java.io.FileInputStream in = new java.io.FileInputStream(current);
            java.io.FileOutputStream outStream = new java.io.FileOutputStream(staged);
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) outStream.write(buf, 0, n);
            in.close();
            outStream.close();
            if (current != baseApk) current.delete();
            try { clearPendingInstallState(); } catch (Throwable ignored) { }
            // 0.7.21 — persist the rebuilt APK's integrity metadata so the
            // installUpdate call (and the resume auto-launch) re-verifies the
            // STAGED copy before the installer intent fires. finalSha256 was
            // already enforced above when present; the staged size always is.
            try {
                android.content.SharedPreferences dprefs = updatePrefs();
                if (finalSha256 != null && finalSha256.trim().length() >= 16) {
                    dprefs.edit().putString(KEY_PENDING_APK_SHA, finalSha256.trim()).apply();
                }
                dprefs.edit().putLong(KEY_PENDING_APK_SIZE, staged.length()).apply();
            } catch (Throwable ignored) { }

            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("apkPath", staged.getAbsolutePath());
            result.put("bytes", staged.length());
            call.resolve(result);
        } catch (Throwable t) {
            Log.w(TAG, "installDeltaUpdate failed", t);
            call.reject("delta-apply-failed", t.getMessage());
        } finally {
            activeDeltaSession = "";
        }
    }

    /** Stream a URL to a file with permissive timeouts (patch-sized artifacts). */
    private void downloadToFile(String url, java.io.File dest) throws Exception {
        // PRODUCTION FIX (mobile "delta-download-failed: failed to connect …
        // after 15000ms"): a single attempt with a 15 s connect timeout made
        // every slow/hiccupy mobile network a hard failure — and the failure
        // aborted the whole delta chain. The patch download is now retried
        // (3 attempts, linear backoff) with a 20 s connect timeout; only the
        // LAST attempt's exception propagates (the web layer then falls back
        // to the full APK).
        // DOWNLOAD ENGINE (0.7.20) — every attempt now goes through the
        // PARALLEL RANGED downloader first (probe once, then 4 concurrent
        // Range streams + per-part inline error surface); the proven single
        // stream stays as the fallback (server without Range support, or a
        // parallel path that failed).
        Throwable last = null;
        for (int attempt = 1; attempt <= 3; attempt++) {
            try {
                downloadPatchOptimized(url, dest, attempt > 1);
                return;
            } catch (Throwable t) {
                last = t;
                Log.w(TAG, "[delta] download attempt " + attempt + "/3 failed: " + t.getMessage());
                if (attempt < 3) {
                    try { Thread.sleep(1500L * attempt); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); throw new Exception("interrupted", ie); }
                }
            }
        }
        throw new Exception(last != null ? last.getMessage() : "download failed after 3 attempts", last);
    }

    // ─── DOWNLOAD ENGINE (0.7.20) — parallel ranged patch downloader ─────────
    // The single-connection path was the root cause of "delta patches crawl
    // while the full APK eats the line": one HttpURLConnection stream pays
    // the full RTT × windows ramp per patch. Now: one cheap ranged probe
    // (bytes=0-0 → 206 + total size), the file is split into ≤4 parts, every
    // part downloads CONCURRENTLY with its own Range request into its own
    // .part file (no shared-writer races), parts are merged in order and the
    // final byte length is verified before the single-stream fallback would
    // ever be considered.

    /** Files smaller than this gain nothing from 4 connections. */
    private static final long PATCH_PARALLEL_MIN_BYTES = 512 * 1024L;
    private static final int PATCH_MAX_PARTS = 4;
    private static final long PATCH_MIN_PART_BYTES = 128 * 1024L;

    private void downloadPatchOptimized(String url, java.io.File dest, boolean isRetry) throws Exception {
        try {
            long total = probeDownloadSize(url);
            if (total >= PATCH_PARALLEL_MIN_BYTES) {
                downloadPatchParallelParts(url, dest, total);
                if (dest.length() == total) return; // verified by merge already
                throw new Exception("parallel-size-mismatch " + dest.length() + "/" + total);
            }
            // Small patch or server without Range support → proven single path.
        } catch (Throwable t) {
            // Parallel path failed (network, server quirk) — fall back to the
            // single stream that served every release before 0.7.20. Clean the
            // partial artifacts first so the fallback starts fresh.
            Log.w(TAG, "[delta] parallel download failed — single-stream fallback: " + t.getMessage());
            java.io.File parent = dest.getParentFile();
            if (parent != null && parent.isDirectory()) {
                for (java.io.File p : parent.listFiles()) {
                    if (p != null && p.getName().startsWith(dest.getName() + ".part")) p.delete();
                }
            }
            try { if (dest.exists()) dest.delete(); } catch (Throwable ignored) { }
        }
        downloadToFileOnce(url, dest, isRetry);
    }

    /** GET Range:bytes=0-0 → total size when the server honors ranges, else -1. */
    private long probeDownloadSize(String url) throws Exception {
        java.net.HttpURLConnection conn = openUpdateConnection(url);
        try {
            conn.setRequestProperty("Range", "bytes=0-0");
            if (activeDeltaSession != null && !activeDeltaSession.isEmpty()) {
                conn.setRequestProperty("X-Blasti-Dl-Session", activeDeltaSession);
            }
            int code = conn.getResponseCode();
            if (code != 206) return -1; // no ranged support → single stream
            String cr = conn.getHeaderField("Content-Range"); // "bytes 0-0/12345"
            if (cr == null) return -1;
            int slash = cr.lastIndexOf('/');
            if (slash <= 0) return -1;
            return Long.parseLong(cr.substring(slash + 1).trim());
        } finally {
            try { java.io.InputStream i = conn.getInputStream(); if (i != null) i.close(); } catch (Throwable ignored) { }
            conn.disconnect();
        }
    }

    private void downloadPatchParallelParts(String url, java.io.File dest, long total) throws Exception {
        int parts = (int) Math.min(PATCH_MAX_PARTS, Math.max(2, total / PATCH_MIN_PART_BYTES));
        long partSize = total / parts;
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(parts);
        java.io.File[] partFiles = new java.io.File[parts];
        try {
            java.util.List<java.util.concurrent.Future<Boolean>> futures = new java.util.ArrayList<>();
            for (int i = 0; i < parts; i++) {
                final long start = (long) i * partSize;
                final long end = (i == parts - 1) ? total - 1 : start + partSize - 1;
                final java.io.File pf = new java.io.File(dest.getParentFile(), dest.getName() + ".part" + i);
                partFiles[i] = pf;
                final int idx = i;
                futures.add(pool.submit(() -> {
                    try {
                        downloadRangeToFile(url, start, end, pf);
                        return true;
                    } catch (Throwable t) {
                        Log.w(TAG, "[delta] part " + idx + " (" + start + "-" + end + ") failed: " + t.getMessage());
                        return false;
                    }
                }));
            }
            boolean allOk = true;
            for (java.util.concurrent.Future<Boolean> f : futures) {
                Boolean ok = f.get(180, java.util.concurrent.TimeUnit.SECONDS);
                if (ok == null || !ok) allOk = false;
            }
            if (!allOk) throw new Exception("parallel-parts-failed");
            mergePartFiles(partFiles, dest, total);
        } finally {
            pool.shutdownNow();
            for (java.io.File pf : partFiles) { if (pf != null) { try { pf.delete(); } catch (Throwable ignored) { } } }
        }
    }

    private void downloadRangeToFile(String url, long start, long end, java.io.File dest) throws Exception {
        java.net.HttpURLConnection conn = openUpdateConnection(url);
        try {
            conn.setRequestProperty("Range", "bytes=" + start + "-" + end);
            if (activeDeltaSession != null && !activeDeltaSession.isEmpty()) {
                conn.setRequestProperty("X-Blasti-Dl-Session", activeDeltaSession);
            }
            int code = conn.getResponseCode();
            if (code == 429) {
                long waitMs = 4000;
                try { waitMs = Math.max(1000, Integer.parseInt(conn.getHeaderField("Retry-After")) * 1000L); } catch (Throwable ignored) { }
                try { Thread.sleep(Math.min(waitMs, 15000)); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
                throw new Exception("http-429");
            }
            if (code != 206) throw new Exception("part-http-" + code);
            java.io.InputStream in = conn.getInputStream();
            java.io.FileOutputStream out = new java.io.FileOutputStream(dest);
            byte[] buf = new byte[1 << 16];
            int n;
            long got = 0;
            while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); got += n; }
            in.close();
            out.close();
            long expected = end - start + 1;
            if (got != expected) throw new Exception("part-short-read " + got + "/" + expected);
        } finally {
            conn.disconnect();
        }
    }

    private void mergePartFiles(java.io.File[] parts, java.io.File dest, long expectedTotal) throws Exception {
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(dest)) {
            byte[] buf = new byte[1 << 16];
            long merged = 0;
            for (java.io.File pf : parts) {
                if (pf == null || !pf.exists()) throw new Exception("merge-missing-part");
                try (java.io.FileInputStream in = new java.io.FileInputStream(pf)) {
                    int n;
                    while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); merged += n; }
                }
            }
            if (merged != expectedTotal) throw new Exception("merge-size-mismatch " + merged + "/" + expectedTotal);
        }
    }

    /** Shared connection factory (timeouts kept permissive for mobile networks). */
    private java.net.HttpURLConnection openUpdateConnection(String url) throws Exception {
        // TLS stays on the platform default (network_security_config.xml) —
        // no trust-all overrides; the VPS serves a valid certificate chain.
        java.net.URL u = new java.net.URL(url.trim());
        java.net.HttpURLConnection conn = (java.net.HttpURLConnection) u.openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setInstanceFollowRedirects(true);
        return conn;
    }

    private void downloadToFileOnce(String url, java.io.File dest, boolean isRetry) throws Exception {
        // TLS stays on the platform default (network_security_config.xml) —
        // no trust-all overrides; the VPS serves a valid certificate chain.
        java.net.HttpURLConnection conn = openUpdateConnection(url);
        if (activeDeltaSession != null && !activeDeltaSession.isEmpty()) {
            conn.setRequestProperty("X-Blasti-Dl-Session", activeDeltaSession);
        }
        // 20 s connect on (re)tries — mobile networks routinely exceed 15 s
        // for the first TLS+TCP handshake (production log: connect timeout at
        // exactly 15000ms). Read timeout unchanged (patches are small).
        conn.setConnectTimeout(isRetry ? 20000 : 15000);
        int code = conn.getResponseCode();
        if (code == 429) {
            long waitMs = 4000;
            try { waitMs = Math.max(1000, Integer.parseInt(conn.getHeaderField("Retry-After")) * 1000L); } catch (Throwable ignored) { }
            conn.disconnect();
            try { Thread.sleep(Math.min(waitMs, 15000)); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
            throw new Exception("http-429");
        }
        if (code < 200 || code >= 300) {
            conn.disconnect();
            throw new Exception("http-" + code);
        }
        java.io.InputStream in = conn.getInputStream();
        java.io.FileOutputStream out = new java.io.FileOutputStream(dest);
        byte[] buf = new byte[1 << 16];
        int n;
        long total = 0;
        while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); total += n; }
        in.close();
        out.close();
        conn.disconnect();
        if (total <= 0) throw new Exception("empty-body");
    }

    private boolean sha256Matches(java.io.File file, String expectedHex) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            java.io.FileInputStream in = new java.io.FileInputStream(file);
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            in.close();
            byte[] digest = md.digest();
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) sb.append(String.format("%02x", b));
            return sb.toString().equalsIgnoreCase(expectedHex.trim());
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * Apply a BLSTDLT1 binary-delta (format contract in
     * packages/binary-delta/index.js — identical byte layout):
     *   magic "BLSTDLT1" (8B) · u32be headerLen · JSON header
     *   { v:1, fromSize, toSize, fromSha256, toSha256, ops } · zlib(ops)
     *   ops: 0x01 COPY varint:len varint:oldOffset · 0x02 DATA varint:len bytes
     * Throws when ANY verification fails (input sha, output sha, sizes) —
     * the caller then falls back to the full APK.
     */
    private void applyBinaryDelta(java.io.File baseFile, java.io.File deltaFile, java.io.File outFile) throws Exception {
        byte[] deltaBytes = readFileBytes(deltaFile);
        if (deltaBytes.length < 12) throw new Exception("delta-too-small");
        byte[] magic = new byte[] { 'B', 'L', 'S', 'T', 'D', 'L', 'T', '1' };
        for (int i = 0; i < 8; i++) {
            if (deltaBytes[i] != magic[i]) throw new Exception("bad-magic");
        }
        long headerLen = ((deltaBytes[8] & 0xFFL) << 24) | ((deltaBytes[9] & 0xFFL) << 16)
            | ((deltaBytes[10] & 0xFFL) << 8) | (deltaBytes[11] & 0xFFL);
        if (headerLen <= 2 || headerLen > 65536 || 12 + headerLen > deltaBytes.length) {
            throw new Exception("bad-header-length");
        }
        String headerJson = new String(deltaBytes, 12, (int) headerLen, "UTF-8");
        org.json.JSONObject header = new org.json.JSONObject(headerJson);
        long toSize = header.getLong("toSize");
        String expectedToSha = header.optString("toSha256", "");
        String expectedFromSha = header.optString("fromSha256", "");

        // Input anchor: the base file must be EXACTLY the artifact the patch
        // was diffed against (signature/channel mismatch → clean fallback).
        if (!expectedFromSha.isEmpty() && !sha256Matches(baseFile, expectedFromSha)) {
            throw new Exception("base-sha-mismatch");
        }

        java.util.zip.Inflater inflater = new java.util.zip.Inflater();
        inflater.setInput(deltaBytes, 12 + (int) headerLen, deltaBytes.length - 12 - (int) headerLen);
        java.io.ByteArrayOutputStream opsBuf = new java.io.ByteArrayOutputStream();
        byte[] infBuf = new byte[1 << 16];
        while (!inflater.finished()) {
            int n = inflater.inflate(infBuf);
            if (n == 0 && inflater.needsInput()) throw new Exception("delta-truncated");
            if (n == 0 && inflater.needsDictionary()) throw new Exception("delta-dictionary");
            opsBuf.write(infBuf, 0, n);
        }
        inflater.end();
        byte[] ops = opsBuf.toByteArray();

        java.io.RandomAccessFile base = new java.io.RandomAccessFile(baseFile, "r");
        java.io.FileOutputStream out = new java.io.FileOutputStream(outFile);
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        byte[] copyBuf = new byte[1 << 16];
        long written = 0;
        int p = 0;
        try {
            while (p < ops.length) {
                int op = ops[p++] & 0xFF;
                if (op == 0x01) { // COPY
                    long[] lenRef = readVarint(ops, p); p = (int) lenRef[1];
                    long[] offRef = readVarint(ops, p); p = (int) offRef[1];
                    long len = lenRef[0], off = offRef[0];
                    if (off + len > baseFile.length()) throw new Exception("copy-out-of-bounds");
                    long remaining = len;
                    long src = off;
                    base.seek(src);
                    while (remaining > 0) {
                        int take = (int) Math.min(remaining, copyBuf.length);
                        int r = base.read(copyBuf, 0, take);
                        if (r != take) throw new Exception("short-read");
                        out.write(copyBuf, 0, r);
                        md.update(copyBuf, 0, r);
                        remaining -= r;
                        written += r;
                    }
                } else if (op == 0x02) { // DATA
                    long[] lenRef = readVarint(ops, p); p = (int) lenRef[1];
                    long len = lenRef[0];
                    if (p + len > ops.length) throw new Exception("data-out-of-bounds");
                    out.write(ops, p, (int) len);
                    md.update(ops, p, (int) len);
                    p += (int) len;
                    written += len;
                } else {
                    throw new Exception("unknown-op-" + op);
                }
            }
        } finally {
            base.close();
            out.close();
        }
        if (written != toSize) {
            outFile.delete();
            throw new Exception("size-mismatch: " + written + " != " + toSize);
        }
        if (!expectedToSha.isEmpty() && !sha256Matches(outFile, expectedToSha)) {
            outFile.delete();
            throw new Exception("output-sha-mismatch");
        }
    }

    /** LEB128 unsigned varint → { value, newPos } (mirrors the JS writer). */
    private long[] readVarint(byte[] buf, int pos) throws Exception {
        long result = 0;
        int shift = 0;
        int p = pos;
        while (true) {
            if (p >= buf.length) throw new Exception("varint-oob");
            int b = buf[p++] & 0xFF;
            result += (long) (b & 0x7F) << shift;
            if ((b & 0x80) == 0) return new long[] { result, p };
            shift += 7;
            if (shift > 42) throw new Exception("varint-too-long");
        }
    }

    private byte[] readFileBytes(java.io.File f) throws Exception {
        byte[] data = new byte[(int) f.length()];
        java.io.FileInputStream in = new java.io.FileInputStream(f);
        int off = 0;
        while (off < data.length) {
            int r = in.read(data, off, data.length - off);
            if (r < 0) break;
            off += r;
        }
        in.close();
        if (off != data.length) throw new Exception("short-file");
        return data;
    }

    // ─── Install-permission plumbing ────────────────────────────────────────

    /**
     * Internal: open the system "Install unknown apps" grant screen for THIS
     * app. Used by installUpdate when canRequestPackageInstalls() is false
     * and exposed directly as a plugin method so the web layer can drive the
     * user back here after an interrupted grant.
     */
    private void openInstallPermissionSettingsInternal() {
        try {
            android.content.Intent settings = new android.content.Intent(
                android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                android.net.Uri.parse("package:" + getContext().getPackageName()));
            settings.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(settings);
        } catch (Throwable t) {
            // Some OEM builds lack the action — fall back to the app details
            // screen where the same toggle lives.
            try {
                android.content.Intent fallback = new android.content.Intent(
                    android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    android.net.Uri.parse("package:" + getContext().getPackageName()));
                fallback.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(fallback);
            } catch (Throwable ignored) { }
        }
    }

    /**
     * Plugin method: open the system "Install unknown apps" screen for this
     * app so the user can grant the install authority, then report the
     * CURRENT grant state. Returns { ok, canInstall }.
     */
    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        openInstallPermissionSettingsInternal();
        JSObject result = new JSObject();
        boolean canInstall = false;
        try {
            canInstall = getContext().getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) { }
        result.put("ok", true);
        result.put("canInstall", canInstall);
        call.resolve(result);
    }

    /**
     * Plugin method (0.6.17): SIDE-EFFECT-FREE permission probe —
     * { canInstall }. The web layer uses it to distinguish "the
     * user returned from the settings screen with the toggle ON" (safe to
     * re-offer the install) from "still ungranted" (keep showing the hint)
     * WITHOUT opening the settings screen again — the probe replaces the
     * old pattern where the only way to read the state was to open settings
     * (which was itself half of the redirect loop).
     */
    @PluginMethod
    public void getInstallPermissionState(PluginCall call) {
        JSObject result = new JSObject();
        result.put("canInstall", canRequestInstalls());
        call.resolve(result);
    }
}
