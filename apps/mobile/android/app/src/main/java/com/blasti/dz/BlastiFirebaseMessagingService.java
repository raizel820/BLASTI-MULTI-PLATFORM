package com.blasti.dz;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;

import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * BLASTI FirebaseMessagingService (0.6.145, hardened 0.8.10) — native
 * phone-call renderer for customer turn-call DATA pushes.
 *
 * Scenarios handled:
 *   1. App OPEN + screen UNLOCKED (MainActivity.isAppForeground()):
 *      Posts a clean non-insistent notification so the in-app full-screen
 *      AggressiveTurnAlert owns the alarm (prevents double overlapping audio).
 *   2. App BACKGROUND/CLOSED + screen UNLOCKED (user in WhatsApp/other apps):
 *      Posts a compact Messenger/WhatsApp-style floating heads-up banner on
 *      `blasti-lockscreen-v2` (PRIORITY_MAX, CATEGORY_CALL, custom alarm,
 *      FLAG_INSISTENT, Stop button + swipe-to-stop, tap opens app).
 *   3. Device LOCKED OR screen OFF (app open, background, or closed):
 *      Wakes the screen briefly via ACQUIRE_CAUSES_WAKEUP WakeLock, posts a
 *      VISIBILITY_PUBLIC call notification, and fires a fullScreenIntent to
 *      BlastiTurnCallActivity (ticket hero + pulsing ring + RTL-safe
 *      Slide-to-Stop + USAGE_ALARM looping sound).
 */
public class BlastiFirebaseMessagingService extends MessagingService {

    static final int TURN_CALL_NOTIFICATION_ID = 4242;
    static final int TURN_APPROACHING_NOTIFICATION_ID = 4243;
    static final String TURN_TAG_PREFIX = "blasti-turn-";

    private static final String ACTION_STOP = BlastiNotificationDismissReceiver.ACTION_STOP_TURN_ALERT;
    private static final String EXTRA_NOTIFICATION_ID = BlastiNotificationDismissReceiver.EXTRA_NOTIFICATION_ID;
    private static final String EXTRA_NOTIFICATION_TAG = BlastiNotificationDismissReceiver.EXTRA_NOTIFICATION_TAG;
    private static final long[] CALL_VIBRATION_PATTERN = new long[]{ 0, 500, 300, 500, 300, 800 };

    @Override
    public void onMessageReceived(RemoteMessage remoteMessage) {
        // Plugin plumbing FIRST: preserves Capacitor pushReceived & token hooks.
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
        } catch (Throwable t) {
            android.util.Log.w("BlastiFcm", "onMessageReceived render failed", t);
        }
    }

    // ─── TURN_CALL — phone-call treatment ──────────────────────────────────

    private void showTurnCall(Map<String, String> data) {
        // 0.8.10 CRITICAL: channels MUST exist even if FCM cold-started this
        // service without MainActivity ever running (otherwise Android 8+
        // silently drops the notification).
        BlastiNativeStatus.ensureNotificationChannelsInternal(this);

        String title = value(data, "title", "BLASTI");
        String body = value(data, "body", "");
        String ticket = value(data, "ticketNumber", "");
        String reservationId = value(data, "reservationId", "");
        String agencyName = value(data, "agencyName", "");
        String counterName = value(data, "counterName", "");

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int id = TURN_CALL_NOTIFICATION_ID;
        String tag = reservationId.isEmpty() ? null : TURN_TAG_PREFIX + reservationId;
        boolean lockedOrScreenOff = isLockedOrScreenOff();
        boolean inForeground = MainActivity.isAppForeground();
        boolean fsiAllowed = BlastiNativeStatus.hasFullScreenIntentPermission(this);

        // Persist so JS cold-start/resume picks up the exact ticket/agency/counter.
        BlastiNativeStatus.savePendingTurnCall(this, reservationId, ticket, agencyName, counterName);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(
                this, BlastiNativeStatus.LOCKSCREEN_CHANNEL_ID_V2)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(inForeground && !lockedOrScreenOff
                ? NotificationCompat.PRIORITY_HIGH
                : NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setAutoCancel(true)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setColor(android.graphics.Color.parseColor("#10b981"))
            .setVibrate(CALL_VIBRATION_PATTERN)
            .setOngoing(false);

        PendingIntent contentPi = buildContentPendingIntent(id, true);
        if (contentPi != null) builder.setContentIntent(contentPi);
        PendingIntent stopPi = buildStopPendingIntent(id, tag);
        if (stopPi != null) builder.setDeleteIntent(stopPi);

        boolean willLaunchFsi = lockedOrScreenOff && fsiAllowed;
        if (willLaunchFsi) {
            wakeScreenBriefly();
            attachFullScreenIntent(builder, id, title, body, ticket, tag);
        }

        // 0.8.10 — True Android 12–16 CallStyle incoming-call banner when
        // unlocked in background/closed (or locked without FSI permission).
        boolean usedCallStyle = false;
        if (!willLaunchFsi && !inForeground && contentPi != null && stopPi != null) {
            try {
                String callerLabel = !ticket.isEmpty()
                    ? (agencyName.isEmpty() ? ticket : agencyName + " · " + ticket)
                    : (agencyName.isEmpty() ? title : agencyName);
                Person caller = new Person.Builder()
                    .setName(callerLabel)
                    .setImportant(true)
                    .build();
                builder.setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, stopPi, contentPi));
                builder.setOngoing(true);
                builder.setAutoCancel(false);
                usedCallStyle = true;
            } catch (Throwable ignored) {
                usedCallStyle = false;
            }
        }
        if (!usedCallStyle) {
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(body));
            if (stopPi != null) {
                builder.addAction(new NotificationCompat.Action.Builder(0, "إيقاف / Stop", stopPi).build());
            }
        }

        Notification notification = builder.build();
        // Keep ringing when unlocked + background/closed (or locked without FSI
        // permission). When BlastiTurnCallActivity launches, it loops the alarm.
        if (!willLaunchFsi && !inForeground) {
            notification.flags |= Notification.FLAG_INSISTENT;
        }

        if (tag != null) nm.notify(tag, id, notification);
        else nm.notify(id, notification);
    }

    // ─── TURN_APPROACHING — minimal heads-up with Stop ─────────────────────

    private void showTurnApproaching(Map<String, String> data) {
        BlastiNativeStatus.ensureNotificationChannelsInternal(this);

        String title = value(data, "title", "BLASTI");
        String body = value(data, "body", "");
        String reservationId = value(data, "reservationId", "");

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int id = TURN_APPROACHING_NOTIFICATION_ID;
        String tag = reservationId.isEmpty() ? null : TURN_TAG_PREFIX + reservationId;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(
                this, BlastiNativeStatus.LOCKSCREEN_CHANNEL_ID_V2)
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

    private boolean isLockedOrScreenOff() {
        try {
            Object kg = getSystemService(Context.KEYGUARD_SERVICE);
            if (kg instanceof KeyguardManager && ((KeyguardManager) kg).isKeyguardLocked()) {
                return true;
            }
        } catch (Throwable ignored) { }
        try {
            Object pm = getSystemService(Context.POWER_SERVICE);
            if (pm instanceof PowerManager) {
                PowerManager powerManager = (PowerManager) pm;
                boolean interactive = Build.VERSION.SDK_INT >= 20
                    ? powerManager.isInteractive()
                    : powerManager.isScreenOn();
                if (!interactive) return true;
            }
        } catch (Throwable ignored) { }
        return false;
    }

    @SuppressWarnings("deprecation")
    private void wakeScreenBriefly() {
        try {
            Object pm = getSystemService(Context.POWER_SERVICE);
            if (!(pm instanceof PowerManager)) return;
            PowerManager.WakeLock wl = ((PowerManager) pm).newWakeLock(
                PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE,
                "blasti:turn-call-wake");
            wl.acquire(5000L);
        } catch (Throwable ignored) { }
    }

    private PendingIntent buildContentPendingIntent(int id, boolean turnCall) {
        try {
            Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
            if (launch == null) return null;
            launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
            if (turnCall) launch.putExtra("blastiFromTurnCall", true);
            return PendingIntent.getActivity(
                this, id, launch,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private PendingIntent buildStopPendingIntent(int id, String tag) {
        try {
            Intent stopIntent = new Intent(this, BlastiNotificationDismissReceiver.class);
            stopIntent.setAction(ACTION_STOP);
            stopIntent.putExtra(EXTRA_NOTIFICATION_ID, id);
            if (tag != null) stopIntent.putExtra(EXTRA_NOTIFICATION_TAG, tag);
            return PendingIntent.getBroadcast(
                this, id + 2, stopIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void attachContentIntent(NotificationCompat.Builder builder, int id, boolean turnCall) {
        PendingIntent pi = buildContentPendingIntent(id, turnCall);
        if (pi != null) builder.setContentIntent(pi);
    }

    private void attachFullScreenIntent(
        NotificationCompat.Builder builder, int id,
        String title, String body, String ticket, String tag) {
        try {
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

    private void attachStopControls(NotificationCompat.Builder builder, int id, String tag) {
        PendingIntent stopPi = buildStopPendingIntent(id, tag);
        if (stopPi != null) {
            builder.setDeleteIntent(stopPi);
            builder.addAction(new NotificationCompat.Action.Builder(0, "إيقاف / Stop", stopPi).build());
        }
    }

    private static String value(Map<String, String> data, String key, String fallback) {
        String v = data.get(key);
        return (v == null || v.trim().isEmpty()) ? fallback : v;
    }
}
