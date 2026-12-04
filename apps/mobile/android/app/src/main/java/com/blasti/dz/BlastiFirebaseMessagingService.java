package com.blasti.dz;

import android.app.KeyguardManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import android.app.PendingIntent;

import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * BLASTI FirebaseMessagingService (0.6.145) — the call-style renderer for
 * the customer call-turn DATA pushes (Task: "update the mobile app
 * notifications for customer to be native phone notification when call
 * turn").
 *
 * WHY THIS EXISTS: the API sends turn calls as DATA-ONLY FCM messages
 * (sendTurnCallPush / notification-worker) precisely so this service can
 * render them natively even when the app process is DEAD. The 0.6.126 audit
 * note in AndroidManifest.xml records that the class was never committed —
 * the stock Capacitor MessagingService was bound instead, which discards
 * data-only payloads when no JS is alive (app closed / backgrounded): the
 * closed-app scenarios of the call-turn spec produced NO notification.
 *
 * WHAT IT RENDERS (server data payload: type/title/body/ticketNumber/
 * reservationId/agencyName/agencyNameAr/counterName):
 *
 *   • type=TURN_CALL — the phone-call treatment:
 *       - high-importance channel (heads-up banner when unlocked+background;
 *         scenario 2's "mini notification just like calls, message with
 *         stop button"),
 *       - full content visible on the lock screen (VISIBILITY_PUBLIC),
 *       - device LOCKED → full-screen intent to BlastiTurnCallActivity —
 *         the dedicated phone-call screen with the ticket information and
 *         the stop slide button (scenario 3),
 *       - "Stop" action + swipe dismiss via BlastiNotificationDismissReceiver.
 *
 *   • type=TURN_APPROACHING / ADVANCE_WARNING — the minimal heads-up with a
 *     Stop action; never a full-screen takeover.
 *
 * EXTENDING THE STOCK SERVICE (not FirebaseMessagingService) keeps the
 * Capacitor push plugin fully functional: super.* still forwards remote
 * messages/tokens to PushNotificationsPlugin, so JS pushReceived /
 * registration events and token uploads behave exactly as before.
 */
public class BlastiFirebaseMessagingService extends MessagingService {

    /** Turn-call notification ids — MUST match the JS socket path
     *  (apps/web notification-channel.ts TURN_ALERT_NOTIFICATION_ID 4242 /
     *  TURN_APPROACHING_NOTIFICATION_ID 4243) so the socket-posted and
     *  push-posted notifications dedupe into one shade entry. */
    static final int TURN_CALL_NOTIFICATION_ID = 4242;
    static final int TURN_APPROACHING_NOTIFICATION_ID = 4243;
    static final String TURN_TAG_PREFIX = "blasti-turn-";

    static final String LOCKSCREEN_CHANNEL_ID = "blasti-lockscreen";

    private static final String ACTION_STOP = "com.blasti.dz.STOP_TURN_ALERT";
    private static final String EXTRA_NOTIFICATION_ID = "notificationId";
    private static final String EXTRA_NOTIFICATION_TAG = "notificationTag";

    @Override
    public void onMessageReceived(RemoteMessage remoteMessage) {
        // Plugin plumbing FIRST: pushReceived/pushNotificationReceived events,
        // background data handling — the Capacitor behavior is unchanged.
        super.onMessageReceived(remoteMessage);

        try {
            Map<String, String> data = remoteMessage.getData();
            if (data == null || data.isEmpty()) return;
            String type = data.get("type");
            if ("TURN_CALL".equals(type)) {
                showTurnCall(data);
            } else if ("TURN_APPROACHING".equals(type) || "ADVANCE_WARNING".equals(type)) {
                showTurnApproaching(data);
            }
            // Other types stay pure-plugin (JS decides; the shell may be alive).
        } catch (Throwable t) {
            // A broken push must never crash the service process.
            android.util.Log.w("BlastiFcm", "onMessageReceived render failed", t);
        }
    }

    // ─── TURN_CALL — phone-call treatment ──────────────────────────────────

    private void showTurnCall(Map<String, String> data) {
        String title = value(data, "title", "BLASTI");
        String body = value(data, "body", "");
        String ticket = value(data, "ticketNumber", "");
        String reservationId = value(data, "reservationId", "");

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int id = TURN_CALL_NOTIFICATION_ID;
        String tag = reservationId.isEmpty() ? null : TURN_TAG_PREFIX + reservationId;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, LOCKSCREEN_CHANNEL_ID)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setAutoCancel(true)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setColor(android.graphics.Color.parseColor("#10b981"))
            // The alert keeps ringing until the user stops it (call parity).
            .setOngoing(false);

        attachContentIntent(builder, id, true);
        attachFullScreenIntentWhenLocked(builder, id, title, body, ticket, tag);
        attachStopControls(builder, id, tag);

        if (tag != null) nm.notify(tag, id, builder.build());
        else nm.notify(id, builder.build());
    }

    // ─── TURN_APPROACHING — minimal heads-up with Stop ─────────────────────

    private void showTurnApproaching(Map<String, String> data) {
        String title = value(data, "title", "BLASTI");
        String body = value(data, "body", "");
        String reservationId = value(data, "reservationId", "");

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int id = TURN_APPROACHING_NOTIFICATION_ID;
        String tag = reservationId.isEmpty() ? null : TURN_TAG_PREFIX + reservationId;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, LOCKSCREEN_CHANNEL_ID)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_EVENT)
            .setAutoCancel(true)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setColor(android.graphics.Color.parseColor("#10b981"));

        attachContentIntent(builder, id, false);
        attachStopControls(builder, id, tag);

        if (tag != null) nm.notify(tag, id, builder.build());
        else nm.notify(id, builder.build());
    }

    // ─── Shared wiring ─────────────────────────────────────────────────────

    /** Tap → open the app (never the call screen — that is FSI-only). For
     *  TURN_CALL launches, MainActivity's blastiFromTurnCall extra rides
     *  along so the in-app call layout may render over the keyguard when
     *  the user taps the notification while the device is still locked. */
    private void attachContentIntent(NotificationCompat.Builder builder, int id, boolean turnCall) {
        try {
            Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
            if (launch == null) return;
            launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
            if (turnCall) launch.putExtra("blastiFromTurnCall", true);
            PendingIntent pi = PendingIntent.getActivity(
                this, id, launch,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            builder.setContentIntent(pi);
        } catch (Throwable ignored) { }
    }

    /**
     * Scenario 3 — device LOCKED: full-screen intent to the dedicated
     * BlastiTurnCallActivity (ticket card + slide-to-stop). Scoped to this
     * single-purpose activity so the whole app never paints over the
     * keyguard (see the MainActivity manifest comment).
     */
    private void attachFullScreenIntentWhenLocked(
        NotificationCompat.Builder builder, int id,
        String title, String body, String ticket, String tag) {
        try {
            boolean locked = false;
            Object kg = getSystemService(Context.KEYGUARD_SERVICE);
            if (kg instanceof KeyguardManager) locked = ((KeyguardManager) kg).isKeyguardLocked();
            if (!locked) return;

            Intent callScreen = new Intent(this, BlastiTurnCallActivity.class);
            callScreen.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            callScreen.putExtra(BlastiTurnCallActivity.EXTRA_TITLE, title);
            callScreen.putExtra(BlastiTurnCallActivity.EXTRA_BODY, body == null ? "" : body);
            callScreen.putExtra(BlastiTurnCallActivity.EXTRA_TICKET, ticket == null ? "" : ticket);
            callScreen.putExtra(BlastiTurnCallActivity.EXTRA_STOP_LABEL,
                "اسحب لإيقاف التنبيه / Slide to stop");
            callScreen.putExtra(BlastiTurnCallActivity.EXTRA_NOTIFICATION_ID, id);
            if (tag != null) callScreen.putExtra(BlastiTurnCallActivity.EXTRA_NOTIFICATION_TAG, tag);

            PendingIntent pi = PendingIntent.getActivity(
                this, id + 3, callScreen,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            builder.setFullScreenIntent(pi, true);
        } catch (Throwable ignored) { }
    }

    /**
     * Stop action + swipe dismiss — both funnel into
     * BlastiNotificationDismissReceiver (cancel notification, kill
     * vibration, record dismissal so the web layer drops the pending
     * in-app replay on resume).
     */
    private void attachStopControls(NotificationCompat.Builder builder, int id, String tag) {
        try {
            Intent stopIntent = new Intent(this, BlastiNotificationDismissReceiver.class);
            stopIntent.setAction(ACTION_STOP);
            stopIntent.putExtra(EXTRA_NOTIFICATION_ID, id);
            if (tag != null) stopIntent.putExtra(EXTRA_NOTIFICATION_TAG, tag);
            PendingIntent stopPi = PendingIntent.getBroadcast(
                this, id + 2, stopIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            builder.setDeleteIntent(stopPi);
            builder.addAction(new NotificationCompat.Action.Builder(0, "إيقاف / Stop", stopPi).build());
        } catch (Throwable ignored) { }
    }

    private static String value(Map<String, String> data, String key, String fallback) {
        String v = data.get(key);
        return (v == null || v.trim().isEmpty()) ? fallback : v;
    }
}
