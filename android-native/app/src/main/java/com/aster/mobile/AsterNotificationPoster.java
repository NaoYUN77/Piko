package com.aster.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Unified heads-up notification poster shared by both {@link AsterKeepAliveService} and the
 * WorkManager {@link AsterSyncWorker} fallback. Uses {@code aster_alerts_v3} (IMPORTANCE_HIGH,
 * custom crystal chime sound, vibration, public lockscreen visibility) so replies and approvals
 * reliably pop up as floating banners in the background.
 */
public final class AsterNotificationPoster {

    private static final String TAG = "AsterNotificationPoster";
    /** v3 channel: fresh id so upgrading devices receive IMPORTANCE_HIGH + bespoke Piko chime. */
    public static final String CHANNEL_ALERTS_V3 = "aster_alerts_v3";
    private static final String CHANNEL_ALERTS_SILENT = "aster_alerts_silent";
    private static final long[] ALERT_VIBRATION = new long[]{0, 120, 80, 160};
    private static final int MAX_DEDUP_KEYS = 128;
    private static final LinkedHashSet<String> seenDedupKeys = new LinkedHashSet<>();
    private static final AtomicInteger nextId = new AtomicInteger(5000);

    private AsterNotificationPoster() {}

    /**
     * Cross-path deduplicated heads-up poster shared by foreground SSE (while backgrounded),
     * {@link AsterKeepAliveService}, and {@link AsterSyncWorker} so a background reply pops up
     * reliably once and never duplicates.
     */
    public static boolean postDedup(Context context, String dedupKey, String title, String body) {
        if (dedupKey != null && !dedupKey.isEmpty() && !rememberKey(dedupKey)) {
            return false;
        }
        post(context, title, body);
        return true;
    }

    public static boolean postDedup(Context context, String dedupKey, String title, String body, boolean muted) {
        if (dedupKey != null && !dedupKey.isEmpty() && !rememberKey(dedupKey)) {
            return false;
        }
        post(context, title, body, muted);
        return true;
    }

    private static synchronized boolean rememberKey(String key) {
        if (seenDedupKeys.contains(key)) return false;
        seenDedupKeys.add(key);
        while (seenDedupKeys.size() > MAX_DEDUP_KEYS) {
            Iterator<String> it = seenDedupKeys.iterator();
            if (it.hasNext()) {
                it.next();
                it.remove();
            } else {
                break;
            }
        }
        return true;
    }

    public static Uri chimeUri(Context context) {
        return new Uri.Builder()
            .scheme(ContentResolver.SCHEME_ANDROID_RESOURCE)
            .authority(context.getPackageName())
            .appendPath(String.valueOf(R.raw.piko_chime))
            .build();
    }

    public static void post(Context context, String title, String body) {
        boolean muted = AsterKeepAliveService.prefs(context)
            .getBoolean(AsterKeepAliveService.PREF_MUTED, false);
        post(context, title, body, muted);
    }

    public static void post(Context context, String title, String body, boolean muted) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                return;
            }
        }
        ensureAlertChannels(context);

        Intent launch = new Intent(context, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent openApp = PendingIntent.getActivity(context, 0, launch, flags);

        String channelId = muted ? CHANNEL_ALERTS_SILENT : CHANNEL_ALERTS_V3;
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_stat_piko)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setTicker(title + "：" + body)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setOnlyAlertOnce(false)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(muted ? NotificationCompat.PRIORITY_DEFAULT : NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(openApp);

        if (muted) {
            builder.setSilent(true);
        } else {
            builder.setSound(chimeUri(context));
            builder.setVibrate(ALERT_VIBRATION);
            builder.setDefaults(NotificationCompat.DEFAULT_LIGHTS);
        }

        try {
            NotificationManagerCompat.from(context).notify(nextId.incrementAndGet(), builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "Missing POST_NOTIFICATIONS permission", e);
        }
    }

    public static void ensureAlertChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        // Clean up older v2 channel so Settings only displays a single clean alert channel.
        if (manager.getNotificationChannel("aster_alerts_v2") != null) {
            manager.deleteNotificationChannel("aster_alerts_v2");
        }

        if (manager.getNotificationChannel(CHANNEL_ALERTS_V3) == null) {
            NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS_V3,
                "Piko 回复与提醒",
                NotificationManager.IMPORTANCE_HIGH
            );
            alerts.setDescription("Piko 回答完成、敏感操作审批、定时提醒与后台任务横幅弹窗");
            alerts.setSound(
                chimeUri(context),
                new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            );
            alerts.enableLights(true);
            alerts.enableVibration(true);
            alerts.setVibrationPattern(ALERT_VIBRATION);
            alerts.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            alerts.setShowBadge(true);
            manager.createNotificationChannel(alerts);
        }
        if (manager.getNotificationChannel(CHANNEL_ALERTS_SILENT) == null) {
            NotificationChannel silent = new NotificationChannel(
                CHANNEL_ALERTS_SILENT,
                "Piko 静音提醒",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            silent.setDescription("静音模式下的系统通知");
            silent.setSound(null, null);
            silent.enableVibration(false);
            silent.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(silent);
        }
    }
}
