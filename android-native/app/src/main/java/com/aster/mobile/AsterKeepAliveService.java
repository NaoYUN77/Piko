package com.aster.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Foreground keep-alive service (remoteMessaging) holding a lightweight native SSE connection to
 * {@code /api/v1/events} while Aster is backgrounded or screen-locked.
 *
 * Spec 02 rework (ported from the closed Tailscale #120 branch, adapted for EasyTier):
 * - No bearer token: the transport boundary is EasyTier network membership.
 * - START_STICKY in every branch so the system restarts us after process death; config lives in
 *   SharedPreferences, so a null-intent restart (or the BootReceiver path) can resume without the
 *   web UI being involved.
 * - A durable lastEventId cursor is persisted per event and sent as Last-Event-ID / {@code ?after=}
 *   on reconnect, so events that fired during a gap replay instead of being lost.
 * - Backoff climbs 2s → 4s → 8s → 15s → pinned 30s; a default-network NetworkCallback pokes the
 *   worker awake immediately when connectivity returns instead of waiting out the backoff.
 * - The 401/403 suicide branch is gone — password/Bearer auth was removed in PR 1.
 */
public class AsterKeepAliveService extends Service {

    private static final String TAG = "AsterKeepAliveService";

    public static final String ACTION_START = "com.aster.mobile.action.START_KEEPALIVE";
    public static final String ACTION_UPDATE = "com.aster.mobile.action.UPDATE_KEEPALIVE";
    public static final String ACTION_STOP = "com.aster.mobile.action.STOP_KEEPALIVE";

    public static final String EXTRA_BASE_URL = "baseUrl";
    public static final String EXTRA_MUTED = "muted";
    public static final String EXTRA_NOTIFY_ENABLED = "notifyEnabled";

    /** Identifies this client on every request (CSRF: mutations require this custom header). */
    public static final String CLIENT_HEADER = "X-Aster-Client";
    public static final String CLIENT_HEADER_VALUE = "android";

    static final String PREFS_NAME = "aster_keepalive";
    static final String PREF_BASE_URL = "baseUrl";
    static final String PREF_ENABLED = "enabled";
    static final String PREF_USER_DISABLED = "userDisabledKeepAlive";
    static final String PREF_MUTED = "muted";
    static final String PREF_NOTIFY_ENABLED = "notifyEnabled";
    static final String PREF_LAST_EVENT_ID = "lastEventId";

    private static final String CHANNEL_KEEPALIVE = "aster_keepalive";
    /**
     * v2 alert channel: a fresh id so devices upgrading from builds that created
     * {@code aster_alerts} pick up the explicit sound + vibration pattern —
     * channel audio settings are immutable once registered.
     */
    public static final String CHANNEL_ALERTS_V2 = "aster_alerts_v2";
    private static final String CHANNEL_ALERTS_SILENT = "aster_alerts_silent";

    private static final int KEEPALIVE_NOTIFICATION_ID = 101;
    private static final int MAX_DEDUP_KEYS = 128;

    /** Spec 02 backoff ladder in milliseconds; the last rung repeats forever. */
    private static final long[] BACKOFF_LADDER_MS = {2_000L, 4_000L, 8_000L, 15_000L, 30_000L};

    // Default false: a boot- or WorkManager-started service runs without any UI ever having
    // opened, and treating that as foreground would silently swallow every notification while
    // still advancing the cursor. MainActivity flips this to true only when it is really visible.
    private static volatile boolean appForeground = false;
    private static volatile boolean serviceRunning = false;
    /** Live service instance, so setAppForeground() can park/resume the worker immediately. */
    private static volatile AsterKeepAliveService activeInstance = null;

    private final AtomicBoolean active = new AtomicBoolean(false);
    private final AtomicInteger nextAlertId = new AtomicInteger(2000);
    private final LinkedHashSet<String> seenKeys = new LinkedHashSet<>();
    private final Object wakeLock = new Object();

    private volatile String baseUrl = "";
    private volatile boolean muted = false;
    private volatile boolean notifyEnabled = true;
    private volatile long lastEventId = 0;
    private volatile boolean sseConnected = false;
    private volatile HttpURLConnection currentConnection = null;
    private Thread workerThread = null;
    private ConnectivityManager.NetworkCallback networkCallback = null;

    public static void setAppForeground(boolean foreground) {
        appForeground = foreground;
        AsterKeepAliveService service = activeInstance;
        if (service != null) {
            service.onForegroundChanged(foreground);
        }
    }

    public static boolean isRunning() {
        return serviceRunning;
    }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    /** Persisted toggle the BootReceiver and WorkManager consult before reviving the service. */
    public static void setEnabledPreference(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(PREF_ENABLED, enabled).apply();
    }

    public static void setUserDisabledPreference(Context context, boolean disabled) {
        prefs(context).edit().putBoolean(PREF_USER_DISABLED, disabled).apply();
    }

    public static boolean isUserDisabledInPreferences(Context context) {
        return prefs(context).getBoolean(PREF_USER_DISABLED, false);
    }

    /**
     * Defaults to enabled once a valid baseUrl is stored, unless the user explicitly turned
     * keep-alive off in Settings ({@link #PREF_USER_DISABLED}).
     */
    public static boolean isEnabledInPreferences(Context context) {
        SharedPreferences stored = prefs(context);
        if (stored.getBoolean(PREF_USER_DISABLED, false)) {
            return false;
        }
        if (stored.contains(PREF_ENABLED)) {
            return stored.getBoolean(PREF_ENABLED, false);
        }
        String base = stored.getString(PREF_BASE_URL, "");
        return base != null && !base.trim().isEmpty();
    }

    public static String baseUrlFromPreferences(Context context) {
        return prefs(context).getString(PREF_BASE_URL, "");
    }

    public static long lastEventIdFromPreferences(Context context) {
        return prefs(context).getLong(PREF_LAST_EVENT_ID, 0L);
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        ensureChannels();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // START_STICKY everywhere (spec 02 §5.2): a null intent is the system resurrecting us after
        // process death — exactly when we must keep running, so fall through to the resume path.
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            setEnabledPreference(this, false);
            stopWorker();
            unregisterNetworkCallback();
            stopForegroundCompat();
            stopSelf();
            return START_STICKY;
        }

        if (intent != null && intent.hasExtra(EXTRA_MUTED)) {
            this.muted = intent.getBooleanExtra(EXTRA_MUTED, false);
            prefs(this).edit().putBoolean(PREF_MUTED, this.muted).apply();
        }
        if (intent != null && intent.hasExtra(EXTRA_NOTIFY_ENABLED)) {
            this.notifyEnabled = intent.getBooleanExtra(EXTRA_NOTIFY_ENABLED, true);
            prefs(this).edit().putBoolean(PREF_NOTIFY_ENABLED, this.notifyEnabled).apply();
        }

        if (ACTION_UPDATE.equals(action)) {
            if (!serviceRunning) {
                stopSelf();
            }
            return START_STICKY;
        }

        SharedPreferences stored = prefs(this);
        String nextUrl = intent != null ? intent.getStringExtra(EXTRA_BASE_URL) : null;
        if (nextUrl != null && !nextUrl.trim().isEmpty()) {
            stored.edit()
                .putString(PREF_BASE_URL, nextUrl.trim().replaceAll("/+$", ""))
                .putBoolean(PREF_ENABLED, true)
                .apply();
        }

        if (!isEnabledInPreferences(this)) {
            // Never enabled (or the user turned it off) — a system resurrection should exit.
            stopSelf();
            return START_STICKY;
        }

        // Resume path: config comes from preferences, mutated values above already landed there.
        this.muted = stored.getBoolean(PREF_MUTED, false);
        this.notifyEnabled = stored.getBoolean(PREF_NOTIFY_ENABLED, true);
        this.lastEventId = stored.getLong(PREF_LAST_EVENT_ID, 0L);
        String storedUrl = stored.getString(PREF_BASE_URL, "");
        if (storedUrl == null || storedUrl.trim().isEmpty()) {
            stopSelf();
            return START_STICKY;
        }
        boolean connectionChanged = !storedUrl.equals(this.baseUrl);
        this.baseUrl = storedUrl.replaceAll("/+$", "");
        if (ensureLoopbackTunnel()) {
            connectionChanged = true;
        }

        if (!promoteToForeground()) {
            stopSelf();
            return START_STICKY;
        }

        serviceRunning = true;
        AsterSyncWorker.schedule(this);
        registerNetworkCallback();
        if (connectionChanged || workerThread == null || !workerThread.isAlive()) {
            startWorker();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        stopWorker();
        unregisterNetworkCallback();
        serviceRunning = false;
        super.onDestroy();
    }

    /**
     * While the app is foreground the WebView already holds its own /api/v1/events
     * stream, so the native SSE is suspended (current socket dropped, worker parked)
     * to avoid doubling EasyTier traffic and CPU. Re-entering the background wakes
     * the worker immediately so notification delivery resumes without a gap.
     */
    private void onForegroundChanged(boolean foreground) {
        if (foreground) {
            HttpURLConnection conn = currentConnection;
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                    // ignore
                }
            }
            updateKeepAliveNotification(true);
        }
        synchronized (wakeLock) {
            wakeLock.notifyAll();
        }
    }

    private void registerNetworkCallback() {
        if (networkCallback != null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    // Connectivity just returned: kill whatever stalled socket/backoff we are in so
                    // the worker reconnects now instead of up to 30s from now (spec 02 §5.3).
                    HttpURLConnection conn = currentConnection;
                    if (conn != null) {
                        try {
                            conn.disconnect();
                        } catch (Exception ignored) {
                            // ignore
                        }
                    }
                    synchronized (wakeLock) {
                        wakeLock.notifyAll();
                    }
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception e) {
            Log.w(TAG, "Failed to register network callback", e);
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallback() {
        if (networkCallback == null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                cm.unregisterNetworkCallback(networkCallback);
            }
        } catch (Exception ignored) {
            // ignore
        }
        networkCallback = null;
    }

    private boolean promoteToForeground() {
        try {
            Notification notification = buildKeepAliveNotification(appForeground || sseConnected);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    KEEPALIVE_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
                );
            } else {
                startForeground(KEEPALIVE_NOTIFICATION_ID, notification);
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "Failed to start foreground keep-alive service", e);
            return false;
        }
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {
            // ignore
        }
    }

    private void ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        NotificationChannel keepAlive = new NotificationChannel(
            CHANNEL_KEEPALIVE,
            "Piko 后台保活",
            NotificationManager.IMPORTANCE_MIN
        );
        keepAlive.setDescription("保持后台连接以实时接收定时任务、监控和提醒通知");
        keepAlive.setShowBadge(false);
        keepAlive.setSound(null, null);
        keepAlive.enableVibration(false);
        manager.createNotificationChannel(keepAlive);

        AsterNotificationPoster.ensureAlertChannels(this);
    }

    private Notification buildKeepAliveNotification(boolean online) {
        PendingIntent openApp = buildLaunchIntent();
        String statusText = online
            ? "Piko 实时在线 · 监听提醒与任务"
            : "Piko 正在重连内网…";
        return new NotificationCompat.Builder(this, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_stat_piko)
            .setContentTitle("Piko 后台运行中")
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openApp)
            .build();
    }

    private void updateKeepAliveNotification(boolean online) {
        sseConnected = online;
        if (!serviceRunning) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                return;
            }
        }
        try {
            NotificationManagerCompat.from(this).notify(
                KEEPALIVE_NOTIFICATION_ID,
                buildKeepAliveNotification(online || appForeground)
            );
        } catch (SecurityException ignored) {
            // ignore
        }
    }

    private PendingIntent buildLaunchIntent() {
        Intent launch = new Intent(this, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(this, 0, launch, flags);
    }

    private synchronized void startWorker() {
        stopWorker();
        active.set(true);
        workerThread = new Thread(this::runSseLoop, "aster-sse-keepalive");
        workerThread.setDaemon(true);
        workerThread.start();
    }

    private synchronized void stopWorker() {
        active.set(false);
        HttpURLConnection conn = currentConnection;
        currentConnection = null;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
                // ignore
            }
        }
        synchronized (wakeLock) {
            wakeLock.notifyAll();
        }
        if (workerThread != null) {
            workerThread.interrupt();
            workerThread = null;
        }
    }


    /**
     * If the API origin is loopback, start (or restore) the EasyTier --no-tun forward
     * so {@code http://127.0.0.1:<port>} is actually listening. Returns true when the
     * stored base URL changed (the JNI layer may have picked a new port).
     */
    private boolean ensureLoopbackTunnel() {
        String url = this.baseUrl;
        if (url == null) return false;
        if (!url.contains("127.0.0.1") && !url.contains("localhost")) return false;
        if (!AsterEasyTier.ensureRunning(this)) return false;
        String updated = AsterEasyTier.localUrlFromPreferences(this);
        if (updated == null || updated.trim().isEmpty()) return false;
        String normalized = updated.replaceAll("/+$", "");
        if (normalized.equals(this.baseUrl)) return false;
        this.baseUrl = normalized;
        prefs(this).edit().putString(PREF_BASE_URL, this.baseUrl).apply();
        return true;
    }

    private void persistCursor(long id) {
        if (id <= 0 || id <= this.lastEventId) return;
        this.lastEventId = id;
        prefs(this).edit().putLong(PREF_LAST_EVENT_ID, id).apply();
    }

    private void runSseLoop() {
        int backoffIndex = 0;
        while (active.get()) {
            // Foreground: the WebView keeps its own SSE — park this worker (and any
            // socket it owned, closed by onForegroundChanged) until the app is
            // backgrounded again. wait() wakes instantly on onForegroundChanged.
            if (appForeground) {
                synchronized (wakeLock) {
                    // Re-check under the monitor: a background flip between the outer
                    // check and wait() would otherwise be a missed notification.
                    if (appForeground) {
                        try {
                            wakeLock.wait();
                        } catch (InterruptedException ignored) {
                            if (!active.get()) return;
                        }
                    }
                }
                continue;
            }
            HttpURLConnection conn = null;
            try {
                // Re-sync cursor and settings before every connect so events already handled in
                // the foreground are never replayed and fresh background events arrive immediately.
                SharedPreferences stored = prefs(this);
                this.lastEventId = Math.max(this.lastEventId, stored.getLong(PREF_LAST_EVENT_ID, 0L));
                String storedUrl = stored.getString(PREF_BASE_URL, "");
                if (storedUrl != null && !storedUrl.trim().isEmpty()) {
                    this.baseUrl = storedUrl.trim().replaceAll("/+$", "");
                }
                this.muted = stored.getBoolean(PREF_MUTED, false);
                this.notifyEnabled = stored.getBoolean(PREF_NOTIFY_ENABLED, true);

                ensureLoopbackTunnel();
                if (this.baseUrl == null || this.baseUrl.isEmpty()) {
                    throw new IllegalStateException("Missing baseUrl for SSE keep-alive");
                }
                long cursor = this.lastEventId;
                String urlText = this.baseUrl + "/api/v1/events" + (cursor > 0 ? "?after=" + cursor : "");
                URL url = new URL(urlText);
                conn = (HttpURLConnection) url.openConnection();
                currentConnection = conn;
                if (appForeground) {
                    // Foreground flip raced our connect: drop this socket and park above.
                    continue;
                }
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Accept", "text/event-stream");
                conn.setRequestProperty("Cache-Control", "no-cache");
                conn.setRequestProperty(CLIENT_HEADER, CLIENT_HEADER_VALUE);
                if (cursor > 0) {
                    conn.setRequestProperty("Last-Event-ID", String.valueOf(cursor));
                }
                conn.setConnectTimeout(15_000);
                // Server sends `: heartbeat` every 15s; 45s timeout detects stalled mobile NAT sockets.
                conn.setReadTimeout(45_000);
                conn.setDoInput(true);

                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IllegalStateException("Unexpected SSE HTTP status " + status);
                }

                backoffIndex = 0;
                updateKeepAliveNotification(true);
                SseEventParser parser = new SseEventParser();
                try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
                )) {
                    String line;
                    while (active.get() && (line = reader.readLine()) != null) {
                        parser.feedLine(line, this::handleServerEvent);
                    }
                    parser.flush(this::handleServerEvent);
                }
                if (active.get() && !appForeground) {
                    updateKeepAliveNotification(false);
                }
            } catch (Exception e) {
                if (!active.get()) return;
                if (!appForeground) {
                    updateKeepAliveNotification(false);
                }
                Log.d(TAG, "SSE keep-alive disconnected, retrying in "
                    + BACKOFF_LADDER_MS[Math.min(backoffIndex, BACKOFF_LADDER_MS.length - 1)] + "ms");
            } finally {
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
                if (currentConnection == conn) {
                    currentConnection = null;
                }
            }

            if (!active.get()) return;
            long sleepMs = BACKOFF_LADDER_MS[Math.min(backoffIndex, BACKOFF_LADDER_MS.length - 1)];
            // wait() instead of sleep(): the NetworkCallback can cut the backoff short the moment
            // connectivity returns, and stopWorker() can wake us for a clean shutdown.
            synchronized (wakeLock) {
                try {
                    wakeLock.wait(sleepMs);
                } catch (InterruptedException ignored) {
                    if (!active.get()) return;
                }
            }
            backoffIndex = Math.min(backoffIndex + 1, BACKOFF_LADDER_MS.length - 1);
        }
    }

    private void handleServerEvent(String eventType, String data, long id) {
        // Advance the durable cursor first — even events we do not display move the stream position.
        persistCursor(id);

        // When Aster is already visible in the foreground, WebView displays the in-app banner & audio.
        if (appForeground || !notifyEnabled) return;
        SseEventParser.AlertPayload alert = SseEventParser.extractAlert(eventType, data);
        if (alert == null) return;
        // The cursor makes replays possible; a replayed event must not re-notify the user.
        if (!rememberDedupKey(alert.dedupKey)) return;
        AsterNotificationPoster.postDedup(this, alert.dedupKey, alert.title, alert.body, muted);
    }

    private synchronized boolean rememberDedupKey(String key) {
        if (seenKeys.contains(key)) return false;
        seenKeys.add(key);
        while (seenKeys.size() > MAX_DEDUP_KEYS) {
            Iterator<String> it = seenKeys.iterator();
            if (it.hasNext()) {
                it.next();
                it.remove();
            } else {
                break;
            }
        }
        return true;
    }

    void postSystemNotification(String title, String body) {
        AsterNotificationPoster.post(this, title, body, muted);
    }
}
