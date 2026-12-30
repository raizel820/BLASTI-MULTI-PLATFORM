package com.blasti.dz;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.AssetFileDescriptor;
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
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * BLASTI Turn-Call full-screen activity (0.6.145, hardened 0.8.10) — the
 * phone-call screen shown over the lock screen when a turn call fires while
 * the device is locked or screen-off.
 *
 * 0.8.10 fixes:
 *   • Slide-to-Stop track forced to LAYOUT_DIRECTION_LTR with Gravity.LEFT so
 *     dragging right works identically in Arabic RTL, French, and English.
 *   • Alarm MediaPlayer uses AssetFileDescriptor + AudioAttributes.USAGE_ALARM
 *     so it still rings even when media volume is muted.
 *   • Pulsing ticket hero animation + onNewIntent() refresh for singleTop.
 *   • Listens for internal ACTION_STOP_TURN_ALERT broadcasts so stopping from
 *     the notification shade immediately closes this call screen too.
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
    private ObjectAnimator pulseAnimator;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Runnable ringCapRunnable;
    private boolean stopped = false;
    private boolean receiverRegistered = false;
    private OnBackInvokedCallback backInvokedCallback;

    private final BroadcastReceiver stopReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            stopAlert();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyKeyguardFlags();
        registerStopReceiver();
        registerBackCallback();
        bindFromIntent(getIntent());
    }

    private void registerBackCallback() {
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                backInvokedCallback = new OnBackInvokedCallback() {
                    @Override public void onBackInvoked() {
                        stopAlert();
                    }
                };
                getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, backInvokedCallback);
            } catch (Throwable ignored) { }
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        stopped = false;
        stopMediaAndVibrationOnly();
        try {
            if (ringCapRunnable != null) mainHandler.removeCallbacks(ringCapRunnable);
        } catch (Throwable ignored) { }
        applyKeyguardFlags();
        bindFromIntent(intent);
    }

    private void applyKeyguardFlags() {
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
                w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                if (Build.VERSION.SDK_INT >= 30) {
                    WindowInsetsController controller = w.getInsetsController();
                    if (controller != null) {
                        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                        controller.setSystemBarsBehavior(
                            WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    }
                } else {
                    w.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                }
            }
        } catch (Throwable ignored) { }
    }

    private void registerStopReceiver() {
        if (receiverRegistered) return;
        try {
            IntentFilter filter = new IntentFilter(BlastiNotificationDismissReceiver.ACTION_CLOSE_TURN_CALL_UI);
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(stopReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(stopReceiver, filter);
            }
            receiverRegistered = true;
        } catch (Throwable ignored) { }
    }

    private void bindFromIntent(Intent intent) {
        String title = safeExtra(intent, EXTRA_TITLE, "BLASTI");
        String body = safeExtra(intent, EXTRA_BODY, "");
        String ticket = safeExtra(intent, EXTRA_TICKET, "");
        String stopLabel = safeExtra(intent, EXTRA_STOP_LABEL, "اسحب لإيقاف التنبيه / Slide to stop");

        startRingtone();
        startVibration();

        ringCapRunnable = new Runnable() {
            @Override public void run() {
                stopMediaAndVibrationOnly();
            }
        };
        mainHandler.postDelayed(ringCapRunnable, RING_CAP_MS);

        setContentView(buildUi(title, body, ticket, stopLabel));
    }

    private String safeExtra(Intent intent, String key, String fallback) {
        try {
            String v = intent != null ? intent.getStringExtra(key) : null;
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

        TextView brand = new TextView(this);
        brand.setText("BLASTI · بلاصتي");
        brand.setTextColor(Color.parseColor("#8fd4b8"));
        brand.setTextSize(16);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        brand.setGravity(Gravity.CENTER);
        brand.setLetterSpacing(0.15f);
        column.addView(brand);

        TextView callHint = new TextView(this);
        callHint.setText(title);
        callHint.setTextColor(Color.WHITE);
        callHint.setTextSize(26);
        callHint.setTypeface(Typeface.DEFAULT_BOLD);
        callHint.setGravity(Gravity.CENTER);
        callHint.setPadding(0, dp(44), 0, dp(8));
        column.addView(callHint);

        // Ticket number — pulsing call avatar hero
        TextView ticketView = new TextView(this);
        String hero = (ticket == null || ticket.isEmpty()) ? "✔" : ticket;
        ticketView.setText(hero);
        ticketView.setTextColor(Color.WHITE);
        ticketView.setTextSize(hero.length() > 5 ? 42 : 60);
        ticketView.setTypeface(Typeface.DEFAULT_BOLD);
        ticketView.setGravity(Gravity.CENTER);
        GradientDrawable ticketBg = new GradientDrawable();
        ticketBg.setShape(GradientDrawable.OVAL);
        ticketBg.setColor(brandGreen);
        ticketBg.setStroke(dp(3), Color.parseColor("#34d399"));
        ticketView.setBackground(ticketBg);
        LinearLayout.LayoutParams ticketLp = new LinearLayout.LayoutParams(dp(190), dp(190));
        ticketLp.gravity = Gravity.CENTER_HORIZONTAL;
        ticketLp.topMargin = dp(24);
        column.addView(ticketView, ticketLp);

        try {
            if (pulseAnimator != null) pulseAnimator.cancel();
            pulseAnimator = ObjectAnimator.ofPropertyValuesHolder(
                ticketView,
                PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.07f, 1f),
                PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.07f, 1f));
            pulseAnimator.setDuration(1100);
            pulseAnimator.setRepeatCount(ValueAnimator.INFINITE);
            pulseAnimator.start();
        } catch (Throwable ignored) { }

        if (body != null && !body.isEmpty()) {
            TextView bodyView = new TextView(this);
            bodyView.setText(body);
            bodyView.setTextColor(Color.parseColor("#c7d2df"));
            bodyView.setTextSize(17);
            bodyView.setGravity(Gravity.CENTER);
            bodyView.setPadding(dp(12), dp(28), dp(12), 0);
            column.addView(bodyView);
        }

        // Slide-to-stop (RTL-safe: always left → right)
        FrameLayout slideTrack = buildSlideToStop(stopLabel, brandGreen);
        FrameLayout.LayoutParams slideLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, dp(64));
        slideLp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        slideLp.setMargins(dp(24), 0, dp(24), dp(48));
        root.addView(slideTrack, slideLp);

        // 0.8.10 — Android 15/16 edge-to-edge WindowInsets safety so the
        // Slide-to-Stop bar never overlaps the gesture bar or navigation buttons.
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                final FrameLayout.LayoutParams colParams = columnLp;
                final FrameLayout.LayoutParams slParams = slideLp;
                final int baseTop = dp(72);
                final int baseBottom = dp(48);
                root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                    @Override
                    public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                        android.graphics.Insets bars = insets.getInsets(
                            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                        colParams.topMargin = baseTop + bars.top;
                        column.setLayoutParams(colParams);
                        slParams.bottomMargin = baseBottom + bars.bottom;
                        slideTrack.setLayoutParams(slParams);
                        return insets;
                    }
                });
            } catch (Throwable ignored) { }
        }

        return root;
    }

    private FrameLayout buildSlideToStop(final String stopLabel, int brandGreen) {
        final FrameLayout track = new FrameLayout(this);
        // 0.8.10 RTL FIX: keep thumb anchored on the LEFT and sliding RIGHT
        // even when the device locale is Arabic (`supportsRtl="true"`).
        track.setLayoutDirection(View.LAYOUT_DIRECTION_LTR);

        GradientDrawable trackBg = new GradientDrawable();
        trackBg.setCornerRadius(dp(32));
        trackBg.setColor(Color.parseColor("#16233a"));
        trackBg.setStroke(dp(1), Color.parseColor("#25354f"));
        track.setBackground(trackBg);

        final TextView hint = new TextView(this);
        hint.setText(stopLabel);
        hint.setTextColor(Color.parseColor("#9fb2c8"));
        hint.setTextSize(14);
        hint.setTypeface(Typeface.DEFAULT_BOLD);
        hint.setGravity(Gravity.CENTER);
        hint.setPadding(dp(64), 0, dp(16), 0);
        track.addView(hint, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        final FrameLayout thumbBox = new FrameLayout(this);
        GradientDrawable thumbBg = new GradientDrawable();
        thumbBg.setShape(GradientDrawable.OVAL);
        thumbBg.setColor(brandGreen);
        thumbBg.setStroke(dp(2), Color.parseColor("#6ee7b7"));
        thumbBox.setBackground(thumbBg);
        final TextView thumbIcon = new TextView(this);
        thumbIcon.setText("»");
        thumbIcon.setTextColor(Color.WHITE);
        thumbIcon.setTextSize(26);
        thumbIcon.setTypeface(Typeface.DEFAULT_BOLD);
        thumbIcon.setGravity(Gravity.CENTER);
        thumbBox.addView(thumbIcon, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        FrameLayout.LayoutParams thumbLp = new FrameLayout.LayoutParams(dp(56), dp(56));
        thumbLp.gravity = Gravity.LEFT | Gravity.CENTER_VERTICAL;
        thumbLp.setMargins(dp(4), 0, 0, 0);
        track.addView(thumbBox, thumbLp);

        final float[] dragStart = { 0f };
        final boolean[] dragging = { false };

        thumbBox.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN: {
                        dragging[0] = true;
                        dragStart[0] = event.getRawX() - thumbBox.getTranslationX();
                        hint.setAlpha(0.4f);
                        return true;
                    }
                    case MotionEvent.ACTION_MOVE: {
                        if (!dragging[0]) return true;
                        float dx = event.getRawX() - dragStart[0];
                        int max = Math.max(1, track.getWidth() - thumbBox.getWidth() - dp(8));
                        dx = Math.max(0f, Math.min(dx, max));
                        thumbBox.setTranslationX(dx);
                        if (dx >= max - dp(2)) {
                            dragging[0] = false;
                            stopAlert();
                        }
                        return true;
                    }
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL: {
                        if (!dragging[0]) return true;
                        dragging[0] = false;
                        float dx = thumbBox.getTranslationX();
                        int max = Math.max(1, track.getWidth() - thumbBox.getWidth() - dp(8));
                        if (dx >= max * 0.80f) {
                            stopAlert();
                        } else {
                            thumbBox.animate().translationX(0f).setDuration(180).start();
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
        AudioAttributes alarmAttrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        // 0.8.10 FIX: bind USAGE_ALARM on the bundled raw WAV (MediaPlayer.create
        // defaulted to STREAM_MUSIC, leaving the call screen silent when media
        // volume was muted).
        try {
            int resId = getResources().getIdentifier("blasti_alarm", "raw", getPackageName());
            if (resId != 0) {
                AssetFileDescriptor afd = getResources().openRawResourceFd(resId);
                if (afd != null) {
                    MediaPlayer mp = new MediaPlayer();
                    try {
                        mp.setAudioAttributes(alarmAttrs);
                        mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
                        mp.setLooping(true);
                        mp.prepare();
                        mp.start();
                        ringPlayer = mp;
                    } finally {
                        try { afd.close(); } catch (Throwable ignored) { }
                    }
                    return;
                }
            }
        } catch (Throwable ignored) {
            ringPlayer = null;
        }

        try {
            Uri alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (alarmUri == null) alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (alarmUri == null) return;
            MediaPlayer mp = new MediaPlayer();
            mp.setAudioAttributes(alarmAttrs);
            mp.setDataSource(this, alarmUri);
            mp.setLooping(true);
            mp.prepare();
            mp.start();
            ringPlayer = mp;
        } catch (Throwable t) {
            ringPlayer = null;
        }
    }

    private void startVibration() {
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                Object vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                if (vm instanceof VibratorManager) {
                    vibrator = ((VibratorManager) vm).getDefaultVibrator();
                }
            }
            if (vibrator == null) {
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
            if (pulseAnimator != null) {
                pulseAnimator.cancel();
                pulseAnimator = null;
            }
        } catch (Throwable ignored) { }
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

        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                if (tag != null && !tag.isEmpty() && notificationId >= 0) nm.cancel(tag, notificationId);
                else if (notificationId >= 0) nm.cancel(notificationId);
            }
        } catch (Throwable ignored) { }

        BlastiNativeStatus.clearPendingTurnCallInternal(getApplicationContext());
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
        stopAlert();
    }

    @Override
    protected void onDestroy() {
        stopMediaAndVibrationOnly();
        if (Build.VERSION.SDK_INT >= 33 && backInvokedCallback != null) {
            try {
                getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backInvokedCallback);
            } catch (Throwable ignored) { }
            backInvokedCallback = null;
        }
        if (receiverRegistered) {
            try { unregisterReceiver(stopReceiver); } catch (Throwable ignored) { }
            receiverRegistered = false;
        }
        try {
            if (ringCapRunnable != null) mainHandler.removeCallbacks(ringCapRunnable);
        } catch (Throwable ignored) { }
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
