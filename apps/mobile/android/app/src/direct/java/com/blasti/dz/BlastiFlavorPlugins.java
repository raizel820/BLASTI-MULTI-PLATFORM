package com.blasti.dz;

import com.getcapacitor.BridgeActivity;

/**
 * DIRECT-EDITION flavor bootstrap (0.7.05).
 *
 * The ONLY job of this class is to register the edition-specific Capacitor
 * plugins at boot. It exists so MainActivity (in the shared main source set)
 * can call ONE stable name — BlastiFlavorPlugins.register(this) — while each
 * flavor ships its own implementation:
 *
 *   direct (this file) → registers BlastiUpdateInstaller: the server-delivered
 *                        update engine (DownloadManager download, package
 *                        installer, BLSTDLT1 delta patcher). This edition is
 *                        distributed as the website APK / desktop build and
 *                        carries the REQUEST_INSTALL_PACKAGES permission in
 *                        app/src/direct/AndroidManifest.xml.
 *
 *   play               → registers NOTHING extra: the Google Play AAB has no
 *                        self-update engine and no install permission at all
 *                        (Play policy: code must be ABSENT, not disabled).
 */
public final class BlastiFlavorPlugins {

    private BlastiFlavorPlugins() { }

    /** Called once from MainActivity.onCreate, before super.onCreate(). */
    public static void register(BridgeActivity activity) {
        activity.registerPlugin(BlastiUpdateInstaller.class);
    }
}
