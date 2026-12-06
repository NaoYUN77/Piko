package com.aster.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

/**
 * Spec 02 §5.4 — the safety net underneath the foreground service.
 *
 * OEM task killers, force-stops and edge-case crashes can all end the keep-alive service despite
 * START_STICKY. This periodic worker (15min, the minimum WorkManager allows, network-required)
 * does two things on every tick:
 *
 * 1. Service-alive check: if the user enabled keep-alive but the service is dead, restart it.
 * 2. Independent {@code /events/poll?after=} pull: even if the service is alive but its SSE
 *    connection has been silently broken for hours, unseen notification-grade events still reach
 *    the user — the poll advances the same shared lastEventId cursor, so a later SSE replay
 *    dedups them.
 */
public class AsterSyncWorker extends Worker {

    private static final String TAG = "AsterSyncWorker";
    private static final String WORK_NAME = "aster-keepalive-sync";
    private static final long POLL_INTERVAL_MINUTES = 15L;

    public AsterSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    /** Idempotent registration; safe to call from app start and the boot receiver. */
    public static void schedule(Context context) {
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build();
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(
            AsterSyncWorker.class,
            POLL_INTERVAL_MINUTES,
            TimeUnit.MINUTES
        ).setConstraints(constraints).build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request
        );
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        // Rejoin the mesh first so poll / service restart can use the loopback origin.
        AsterEasyTier.ensureRunning(context);
        SharedPreferences prefs = AsterKeepAliveService.prefs(context);
        if (!AsterKeepAliveService.isEnabledInPreferences(context)) {
            return Result.success();
        }
        String baseUrl = prefs.getString(AsterKeepAliveService.PREF_BASE_URL, "");
        if (baseUrl == null || baseUrl.trim().isEmpty()) {
            return Result.success();
        }
        baseUrl = baseUrl.replaceAll("/+$", "");

        // 1. Revive the foreground service if the system killed it and never delivered the restart.
        if (!AsterKeepAliveService.isRunning()) {
            try {
                Intent intent = new Intent(context, AsterKeepAliveService.class);
                intent.setAction(AsterKeepAliveService.ACTION_START);
                ContextCompat.startForegroundService(context, intent);
            } catch (Exception e) {
                Log.w(TAG, "Failed to revive keep-alive service", e);
            }
        }

        // 2. Poll-based fallback so nothing is silently lost even if SSE stays broken.
        // Paginate: the server caps each response, and advancing straight to latestEventId would
        // skip everything past the first page.
        try {
            long cursor = prefs.getLong(AsterKeepAliveService.PREF_LAST_EVENT_ID, 0L);
            for (int page = 0; page < 20; page++) {
                long next = pollEvents(context, baseUrl, cursor);
                if (next <= cursor) break;
                cursor = next;
            }
        } catch (Exception e) {
            Log.w(TAG, "events poll failed, will retry next tick", e);
            return Result.retry();
        }
        return Result.success();
    }

    /** @return the cursor after this page, or {@code cursor} unchanged when the page was the last one */
    private long pollEvents(Context context, String baseUrl, long cursor) throws Exception {
        String urlText = baseUrl + "/api/v1/events/poll?after=" + cursor;
        HttpURLConnection conn = (HttpURLConnection) new URL(urlText).openConnection();
        try {
            conn.setRequestMethod("GET");
            conn.setRequestProperty(AsterKeepAliveService.CLIENT_HEADER, AsterKeepAliveService.CLIENT_HEADER_VALUE);
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            if (conn.getResponseCode() != 200) {
                throw new IllegalStateException("poll status " + conn.getResponseCode());
            }
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = reader.readLine()) != null) {
                    body.append(line);
                }
            }
            JSONObject json = new JSONObject(body.toString());
            long latest = json.optLong("latestEventId", cursor);
            JSONArray events = json.optJSONArray("events");
            boolean notifyEnabled = prefs(context).getBoolean(AsterKeepAliveService.PREF_NOTIFY_ENABLED, true);

            long maxSeen = cursor;
            if (events != null) {
                for (int i = 0; i < events.length(); i++) {
                    JSONObject event = events.optJSONObject(i);
                    if (event == null) continue;
                    long id = event.optLong("id", -1);
                    if (id > maxSeen) {
                        maxSeen = id;
                    }
                    if (!notifyEnabled) continue;
                    String eventType = event.optString("event", "");
                    String data = event.optString("data", "");
                    SseEventParser.AlertPayload alert = SseEventParser.extractAlert(eventType, data);
                    if (alert == null) continue;
                    // The service might have already displayed this one over SSE; both paths dedup
                    // by the shared cursor below rather than perfect cross-path coordination.
                    if (id <= AsterKeepAliveService.lastEventIdFromPreferences(context) && !event.optBoolean("replayed", false)) {
                        continue;
                    }
                    dispatchNotification(context, alert);
                }
            }

            // Advance only to what we actually processed this page; the outer loop re-polls
            // until a page comes back empty or short, at which point latestEventId is reached.
            long advanceTo = maxSeen;
            int count = events != null ? events.length() : 0;
            boolean caughtUp = count == 0 || maxSeen >= latest;
            if (caughtUp) {
                advanceTo = Math.max(maxSeen, latest);
            }
            if (advanceTo > cursor) {
                prefs(context).edit().putLong(AsterKeepAliveService.PREF_LAST_EVENT_ID, advanceTo).apply();
            }
            if (caughtUp) {
                // Signal the outer loop to stop: already at the tip.
                return advanceTo <= cursor ? cursor : advanceTo;
            }
            return advanceTo;
        } finally {
            conn.disconnect();
        }
    }

    private SharedPreferences prefs(Context context) {
        return AsterKeepAliveService.prefs(context);
    }

    private void dispatchNotification(Context context, SseEventParser.AlertPayload alert) {
        AsterNotificationPoster.postDedup(context, alert.dedupKey, alert.title, alert.body);
    }
}
