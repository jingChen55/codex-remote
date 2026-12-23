package com.codexremote.app;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class AgentMonitorService extends Service {
    private static final int FOREGROUND_ID = 10001;
    private ScheduledExecutorService scheduler;
    private final Set<String> activeNotifiedIds = new HashSet<>();
    private String lastWidgetSignature = "";
    private int consecutiveFailures = 0;
    private int pollTick = 0;

    public static void ensureStarted(Context ctx) {
        Intent intent = new Intent(ctx, AgentMonitorService.class);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent);
            } else {
                ctx.startService(intent);
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ApprovalNotificationHelper.ensureChannels(this);
        Notification notif = buildForegroundNotification("正在监听宿主机任务与审批");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(FOREGROUND_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(FOREGROUND_ID, notif);
        }

        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleWithFixedDelay(this::pollOnce, 1, 4, TimeUnit.SECONDS);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private Notification buildForegroundNotification(String subtitle) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
                this,
                FOREGROUND_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(this, ApprovalNotificationHelper.CHANNEL_MONITOR)
                .setSmallIcon(R.mipmap.ic_launcher_foreground)
                .setContentTitle("Codex Remote")
                .setContentText(subtitle)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setContentIntent(pi)
                .build();
    }

    private boolean probeHealthQuick(String baseUrl, int timeoutMs) {
        try {
            URL url = new URL(baseUrl + "/healthz");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            int code = conn.getResponseCode();
            conn.disconnect();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        }
    }

    private String pickFallbackRoute(String currentBase) {
        // Prefer LAN first (fast home Wi-Fi), then remote Tunnel.
        for (String lan : AgentNativePrefs.getLanUrls(this)) {
            if (!lan.equals(currentBase) && probeHealthQuick(lan, 900)) {
                return lan;
            }
        }
        String tunnel = AgentNativePrefs.getTunnelUrl(this);
        if (!tunnel.isEmpty() && !tunnel.equals(currentBase) && probeHealthQuick(tunnel, 4000)) {
            return tunnel;
        }
        return "";
    }

    private void pollOnce() {
        pollTick++;
        try {
            String baseUrl = AgentNativePrefs.getBaseUrl(this);
            String token = AgentNativePrefs.getToken(this);

            // Every ~20s while on Tunnel, probe home LAN for instant low-latency upgrade.
            if (pollTick % 5 == 0 && baseUrl.startsWith("https://")) {
                for (String lan : AgentNativePrefs.getLanUrls(this)) {
                    if (probeHealthQuick(lan, 800)) {
                        AgentNativePrefs.setActiveBaseUrl(this, lan);
                        baseUrl = lan;
                        break;
                    }
                }
            }

            JSONObject approvalsRes;
            JSONObject sessionsRes;
            try {
                approvalsRes = fetchJson(baseUrl + "/api/approvals?state=pending", token);
                sessionsRes = fetchJson(baseUrl + "/api/sessions", token);
            } catch (Exception primaryErr) {
                String fallback = pickFallbackRoute(baseUrl);
                if (fallback.isEmpty()) {
                    throw primaryErr;
                }
                AgentNativePrefs.setActiveBaseUrl(this, fallback);
                baseUrl = fallback;
                approvalsRes = fetchJson(baseUrl + "/api/approvals?state=pending", token);
                sessionsRes = fetchJson(baseUrl + "/api/sessions", token);
            }

            JSONArray approvals = approvalsRes.optJSONArray("approvals");
            JSONArray sessions = sessionsRes.optJSONArray("sessions");

            Set<String> currentPending = new HashSet<>();
            if (approvals != null) {
                for (int i = 0; i < approvals.length(); i++) {
                    JSONObject ap = approvals.optJSONObject(i);
                    if (ap == null) continue;
                    String id = ap.optString("id", "");
                    if (id.isEmpty()) continue;
                    currentPending.add(id);
                    if (!activeNotifiedIds.contains(id)) {
                        activeNotifiedIds.add(id);
                        String cmd = ap.optString("command", "");
                        String target = ap.optString("targetPath", "");
                        String reason = ap.optString("reason", "Codex 请求权限确认");
                        String risk = ap.optString("risk", "medium");
                        String kind = ap.optString("kind", "command");
                        String title = "file_write".equals(kind) ? "Codex 请求文件权限" : "Codex 请求执行命令";
                        String detail = !cmd.isEmpty() ? cmd : target;
                        ApprovalNotificationHelper.showApprovalNotification(this, id, title, detail, reason, risk);
                    }
                }
            }

            // Dismiss notifications for approvals that were already decided on desktop or in-app.
            Set<String> resolved = new HashSet<>();
            for (String prevId : activeNotifiedIds) {
                if (!currentPending.contains(prevId)) {
                    ApprovalNotificationHelper.cancelApprovalNotification(this, prevId);
                    resolved.add(prevId);
                }
            }
            activeNotifiedIds.removeAll(resolved);

            // Build widget snapshot and refresh widgets only when something changed.
            consecutiveFailures = 0;
            JSONObject snapshot = TaskWidgetProvider.buildSnapshotFromApi(true, sessions, approvals);
            String sig = snapshot.optInt("runningCount") + ":" + snapshot.optInt("pendingCount")
                    + ":" + snapshot.optString("primaryTitle") + ":" + snapshot.optString("primaryState")
                    + ":" + snapshot.optBoolean("connected");
            AgentNativePrefs.saveWidgetSnapshot(this, snapshot.toString());
            if (!sig.equals(lastWidgetSignature)) {
                lastWidgetSignature = sig;
                TaskWidgetProvider.updateAllWidgets(this);
            }
        } catch (Exception e) {
            consecutiveFailures++;
            if (consecutiveFailures < 3) {
                return;
            }
            try {
                JSONObject offline = new JSONObject();
                offline.put("connected", false);
                offline.put("runningCount", 0);
                offline.put("pendingCount", 0);
                offline.put("totalCount", 0);
                offline.put("primaryTitle", "未连接宿主机");
                offline.put("primarySub", "请检查 USB 或 Tailscale 连接");
                offline.put("primaryState", "offline");
                offline.put("updatedAt", System.currentTimeMillis());
                String sig = "offline";
                if (!sig.equals(lastWidgetSignature)) {
                    lastWidgetSignature = sig;
                    AgentNativePrefs.saveWidgetSnapshot(this, offline.toString());
                    TaskWidgetProvider.updateAllWidgets(this);
                }
            } catch (Exception ignored) {
            }
        }
    }

    public static JSONObject fetchJson(String urlStr, String token) throws Exception {
        URL url = new URL(urlStr);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(6000);
        conn.setReadTimeout(8000);
        if (token != null && !token.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + token);
        }
        int code = conn.getResponseCode();
        if (code < 200 || code >= 300) {
            conn.disconnect();
            throw new IllegalStateException("HTTP " + code);
        }
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line);
            }
        } finally {
            conn.disconnect();
        }
        return new JSONObject(sb.toString());
    }
}
