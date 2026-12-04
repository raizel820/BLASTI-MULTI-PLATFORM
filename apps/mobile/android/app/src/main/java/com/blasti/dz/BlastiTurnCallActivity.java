package com.blasti.dz;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * BLASTI Turn-Call full-screen activity (0.6.145) — the "phone call" screen
 * for the LOCKED scenario of the customer call-turn notification.
 *
 * USER SPEC (Task 19, scenario 3): when the app is closed / in background
 * AND the screen is locked, the turn call must present a FULL-SCREEN,
 * call-like alert with the ticket information and a STOP SLIDE button —
 * exactly like an incoming phone call.
 *
 * WHY A DEDICATED ACTIVITY (and not MainActivity): the manifest comment on
 * MainActivity explains that showWhenLocked/turnScreenOn were REMOVED from
 * the main activity because ANY foregrounding of the whole app painted the
 * ENTIRE app over the keyguard. This activity is the scoped replacement:
 * a lightweight, single-purpose screen that shows ONLY the ticket card and
 * the slide-to-stop control over the lock screen. The main app never
 * appears above the keyguard.
 *
 * BEHAVIOUR:
 *   • Launched by the notification's full-screen intent when the device is
 *     LOCKED and the alert is a turn CALL (notifyLockscreen → locked &&
 *     callStyle). setTurnScreenOn wakes the display; setShowWhenLocked
 *     paints over the keyguard (Android 8.1+ flags; legacy window flags
 *     before).
 *   • Loops the alarm ringtone (TYPE_ALARM) + a repeating call-like
 *     vibration pattern until the user stops the alert.
 *   • SLIDE-TO-STOP control at the bottom: dragging the thumb to the end of
 *     the track (or reaching the end mid-drag) stops everything — cancels
 *     the notification, kills the vibration/ringtone, records the dismissal
 *     in blasti-native-prefs (same keys as BlastiNotificationDismissReceiver
 *     so the web layer drops the pending in-app replay) and finishes back to
 *     the keyguard.
 *   • Falls back gracefully: every subsystem (sound, vibration, prefs) is
 *     best-effort; a failure never crashes the screen.
 */
public class BlastiTurnCallActivity extends Activity {

    static final String EXTRA_TITLE = "title";
    static final String EXTRA_BODY = "body";
    static final String EXTRA_TICKET = "ticketNumber";
    static final String EXTRA_STOP_LABEL = "stopLabel";
    static final String EXTRA_NOTIFICATION_ID = "notificationId";
    static final String EXTRA_NOTIFICATION_TAG = "notificationTag";

    private static final long RING_CAP_MS = 90_000L;

    private MediaPlayer ringPlayer;
    private Vibrator vibrator;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Runnable ringCapRunnable;
    private boolean stopped = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // ── Keyguard + screen wake policy — SCOPED to this call screen only.
        try {
            Window w = getWindow();
            if (Build.VERSION.SDK_INT >= 27) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } else if (w != null) {
                w.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
            }
            if (w != null) {
                w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                    | WindowManager.LayoutParams.FLAG_FULLSCREEN);
            }
        } catch (Throwable ignored) { }

        String title = safeExtra(EXTRA_TITLE, "BLASTI");
        String body = safeExtra(EXTRA_BODY, "");
        String ticket = safeExtra(EXTRA_TICKET, "");
        String stopLabel = safeExtra(EXTRA_STOP_LABEL, "اسحب لإيقاف التنبيه / Slide to stop");

        startRingtone();
        startVibration();

        // Safety cap — stop ringing after 90s but leave the notification
        // (the heads-up/shade entry stays actionable without the takeover).
        ringCapRunnable = new Runnable() {
            @Override public void run() {
                stopMediaAndVibrationOnly();
            }
        };
        mainHandler.postDelayed(ringCapRunnable, RING_CAP_MS);

        setContentView(buildUi(title, body, ticket, stopLabel));
    }

    private String safeExtra(String key, String fallback) {
        try {
            String v = getIntent() != null ? getIntent().getStringExtra(key) : null;
            return (v == null || v.trim().isEmpty()) ? fallback : v;
        } catch (Throwable t) {
            return fallback;
        }
    }

    // ─── UI ─────────────────────────────────────────────────────────────────

    private View buildUi(String title, String body, String ticket, String stopLabel) {
        int brandGreen = Color.parseColor("#10b981");
        int deepBg = Color.parseColor("#0b1220");

        FrameLayout root = new FrameLayout(this);
        GradientDrawable bg = new GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            new int[]{ Color.parseColor("#101a2c"), deepBg, Color.parseColor("#050a14") });
        root.setBackground(bg);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_HORIZONTAL);
        FrameLayout.LayoutParams columnLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        columnLp.setMargins(dp(24), dp(72), dp(24), dp(24));
        columnLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        root.addView(column, columnLp);

        // Brand row: logo dot + BLASTI
        TextView brand = new TextView(this);
        brand.setText("BLASTI · بلاصتي");
        brand.setTextColor(Color.parseColor("#8fd4b8"));
        brand.setTextSize(16);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        brand.setGravity(Gravity.CENTER);
        brand.setLetterSpacing(0.15f);
        column.addView(brand);

        // Pulsing ring hint (simple animated alpha circle around the ticket)
        TextView callHint = new TextView(this);
        callHint.setText(title);
        callHint.setTextColor(Color.WHITE);
        callHint.setTextSize(22);
        callHint.setTypeface(Typeface.DEFAULT_BOLD);
        callHint.setGravity(Gravity.CENTER);
        callHint.setPadding(0, dp(48), 0, dp(8));
        column.addView(callHint);

        // Ticket number — the hero element, call-avatar style.
        TextView ticketView = new TextView(this);
        String hero = (ticket == null || ticket.isEmpty()) ? "✔" : ticket;
        ticketView.setText(hero);
        ticketView.setTextColor(Color.WHITE);
        ticketView.setTextSize(64);
        ticketView.setTypeface(Typeface.DEFAULT_BOLD);
        ticketView.setGravity(Gravity.CENTER);
        GradientDrawable ticketBg = new GradientDrawable();
        ticketBg.setShape(GradientDrawable.OVAL);
        ticketBg.setColor(Color.parseColor("#10b981"));
        ticketBg.setStroke(dp(3), Color.parseColor("#34d399"));
        ticketView.setBackground(ticketBg);
        LinearLayout.LayoutParams ticketLp = new LinearLayout.LayoutParams(dp(180), dp(180));
        ticketLp.gravity = Gravity.CENTER_HORIZONTAL;
        ticketLp.topMargin = dp(24);
        column.addView(ticketView, ticketLp);

        // Body (agency / counter information)
        if (body != null && !body.isEmpty()) {
            TextView bodyView = new TextView(this);
            bodyView.setText(body);
            bodyView.setTextColor(Color.parseColor("#c7d2df"));
            bodyView.setTextSize(16);
            bodyView.setGravity(Gravity.CENTER);
            bodyView.setPadding(dp(12), dp(28), dp(12), 0);
            column.addView(bodyView);
        }

        // Slide-to-stop — the required "stop slid toggle".
        FrameLayout slideTrack = buildSlideToStop(stopLabel, brandGreen);
        FrameLayout.LayoutParams slideLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, dp(64));
        slideLp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        slideLp.setMargins(dp(24), 0, dp(24), dp(48));
        root.addView(slideTrack, slideLp);

        return root;
    }

    /**
     * Call-style slide-to-stop: a rounded track with a hint label and a
     * draggable thumb. Completing the drag fires stopAlert(); releasing
     * early snaps the thumb back.
     */
    private FrameLayout buildSlideToStop(final String stopLabel, int brandGreen) {
        final FrameLayout track = new FrameLayout(this);
        GradientDrawable trackBg = new GradientDrawable();
        trackBg.setCornerRadius(dp(32));
        trackBg.setColor(Color.parseColor("#16233a"));
        trackBg.setStroke(1, Color.parseColor("#25354f"));
        track.setBackground(trackBg);

        final TextView hint = new TextView(this);
        hint.setText(stopLabel);
        hint.setTextColor(Color.parseColor("#9fb2c8"));
        hint.setTextSize(14);
        hint.setTypeface(Typeface.DEFAULT_BOLD);
        hint.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams hintLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
        track.addView(hint, hintLp);

        final FrameLayout thumbBox = new FrameLayout(this);
        GradientDrawable thumbBg = new GradientDrawable();
        thumbBg.setShape(GradientDrawable.OVAL);
        thumbBg.setColor(brandGreen);
        thumbBg.setStroke(dp(2), Color.parseColor("#6ee7b7"));
        thumbBox.setBackground(thumbBg);
        final TextView thumbIcon = new TextView(this);
        thumbIcon.setText("⇥");
        thumbIcon.setTextColor(Color.WHITE);
        thumbIcon.setTextSize(22);
        thumbIcon.setTypeface(Typeface.DEFAULT_BOLD);
        thumbIcon.setGravity(Gravity.CENTER);
        thumbBox.addView(thumbIcon, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        FrameLayout.LayoutParams thumbLp = new FrameLayout.LayoutParams(dp(56), dp(56));
        thumbLp.gravity = Gravity.START | Gravity.CENTER_VERTICAL;
        thumbLp.setMargins(dp(4), 0, 0, 0);
        track.addView(thumbBox, thumbLp);

        final int[] dragStart = { 0 };
        final boolean[] dragging = { false };

        thumbBox.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN: {
                        dragging[0] = true;
                        dragStart[0] = (int) event.getRawX();
                        hint.setAlpha(0.4f);
                        return true;
                    }
                    case MotionEvent.ACTION_MOVE: {
                        if (!dragging[0]) return true;
                        float dx = event.getRawX() - dragStart[0];
                        int max = track.getWidth() - thumbBox.getWidth() - dp(8);
                        if (max < 1) max = 1;
                        dx = Math.max(0, Math.min(dx, max));
                        thumbBox.setTranslationX(dx);
                        if (dx >= max - dp(2)) {
                            // Reached the end of the track mid-drag → stop now.
                            dragging[0] = false;
                            stopAlert();
                            return true;
                        }
                        return true;
                    }
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL: {
                        if (!dragging[0]) return true;
                        dragging[0] = false;
                        float dx = thumbBox.getTranslationX();
                        int max = track.getWidth() - thumbBox.getWidth() - dp(8);
                        if (max > 0 && dx >= max * 0.85f) {
                            stopAlert();
                        } else {
                            // Snap back (simple animation; frame-accurate not needed)
                            thumbBox.animate().translationX(0).setDuration(180).start();
                            hint.setAlpha(1f);
                        }
                        return true;
                    }
                    default:
                        return true;
                }
            }
        });

        return track;
    }

    // ─── Alert lifecycle ────────────────────────────────────────────────────

    private void startRingtone() {
        try {
            Uri alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (alarmUri == null) alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (alarmUri == null) return;
            // Prefer the bundled BLASTI alarm when present (res/raw/blasti_alarm.wav).
            try {
                android.content.res.Resources res = getResources();
                int resId = res.getIdentifier("blasti_alarm", "raw", getPackageName());
                if (resId != 0) {
                    ringPlayer = MediaPlayer.create(this, resId);
                }
            } catch (Throwable ignored) { }
            if (ringPlayer == null) {
                ringPlayer = new MediaPlayer();
                try {
                    ringPlayer.setDataSource(this, alarmUri);
                    AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build();
                    ringPlayer.setAudioAttributes(attrs);
                    ringPlayer.prepare();
                } catch (Throwable t) {
                    ringPlayer = null;
                }
            }
            if (ringPlayer != null) {
                ringPlayer.setLooping(true);
                ringPlayer.start();
            }
        } catch (Throwable t) {
            ringPlayer = null;
        }
    }

    private void startVibration() {
        try {
            Object vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (vm instanceof VibratorManager) {
                vibrator = ((VibratorManager) vm).getDefaultVibrator();
            } else {
                Object v = getSystemService(Context.VIBRATOR_SERVICE);
                if (v instanceof Vibrator) vibrator = (Vibrator) v;
            }
            if (vibrator == null) return;
            long[] pattern = { 0, 500, 300, 500, 300, 800, 600 };
            if (Build.VERSION.SDK_INT >= 26) {
                vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
            } else {
                vibrator.vibrate(pattern, 0);
            }
        } catch (Throwable t) {
            vibrator = null;
        }
    }

    private void stopMediaAndVibrationOnly() {
        try {
            if (ringPlayer != null) {
                ringPlayer.stop();
                ringPlayer.release();
                ringPlayer = null;
            }
        } catch (Throwable ignored) { }
        BlastiNotificationDismissReceiver.cancelVibration(getApplicationContext());
        vibrator = null;
    }

    /**
     * Full stop: kill the ring/vibration, cancel the notification, record
     * the dismissal (web layer reconciles on resume) and return to the
     * keyguard / previous surface.
     */
    private void stopAlert() {
        if (stopped) return;
        stopped = true;

        Intent intent = getIntent();
        int notificationId = intent != null ? intent.getIntExtra(EXTRA_NOTIFICATION_ID, -1) : -1;
        String tag = intent != null ? intent.getStringExtra(EXTRA_NOTIFICATION_TAG) : null;

        stopMediaAndVibrationOnly();
        try {
            if (ringCapRunnable != null) mainHandler.removeCallbacks(ringCapRunnable);
        } catch (Throwable ignored) { }

        // Cancel the notification (tag-aware, mirrors the dismiss receiver).
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                if (tag != null && !tag.isEmpty() && notificationId >= 0) nm.cancel(tag, notificationId);
                else if (notificationId >= 0) nm.cancel(notificationId);
            }
        } catch (Throwable ignored) { }

        // Record the dismissal so LockscreenNotificationGate drops the
        // pending in-app replay of this event on resume.
        try {
            getSharedPreferences(BlastiNotificationDismissReceiver.PREFS_FILE, Context.MODE_PRIVATE)
                .edit()
                .putLong(BlastiNotificationDismissReceiver.KEY_TURN_DISMISSED_AT, System.currentTimeMillis())
                .putInt(BlastiNotificationDismissReceiver.KEY_TURN_DISMISSED_ID, notificationId)
                .apply();
        } catch (Throwable ignored) { }

        try {
            finish();
        } catch (Throwable ignored) { }
    }

    @Override
    public void onBackPressed() {
        // The back gesture/gesture bar must not strand the user on the call
        // screen: treat it exactly like the slide-to-stop.
        stopAlert();
    }

    @Override
    protected void onDestroy() {
        stopMediaAndVibrationOnly();
        try {
            if (ringCapRunnable != null) mainHandler.removeCallbacks(ringCapRunnable);
        } catch (Throwable ignored) { }
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
