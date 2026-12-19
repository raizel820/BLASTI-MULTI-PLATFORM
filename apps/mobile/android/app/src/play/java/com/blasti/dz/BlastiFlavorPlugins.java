package com.blasti.dz;

import com.getcapacitor.BridgeActivity;

/**
 * PLAY-EDITION flavor bootstrap (0.7.05) — deliberate NO-OP.
 *
 * The Google Play AAB must not contain the self-update engine (DownloadManager
 * download → package installer → BLSTDLT1 delta patcher) nor the
 * REQUEST_INSTALL_PACKAGES permission — Play policy requires such code to be
 * ABSENT from the bundle, not merely switched off. The direct flavor's
 * BlastiUpdateInstaller / BlastiFlavorPlugins are NOT compiled into this
 * source set; MainActivity calls the same stable entry point
 * (BlastiFlavorPlugins.register) and this implementation registers nothing.
 *
 * Update checks / payment surfaces are excluded from the WEB layer too — the
 * play web export aliases every update/download/payment module to a stub
 * (next.config.ts → PLAY_EDITION_ALIASES), so no JS in this bundle ever tries
 * to call the plugin that does not exist here.
 */
public final class BlastiFlavorPlugins {

    private BlastiFlavorPlugins() { }

    /** Called once from MainActivity.onCreate — intentionally empty on play. */
    public static void register(BridgeActivity activity) {
        // Play edition: no edition-specific plugins (no updater, no installer).
    }
}
