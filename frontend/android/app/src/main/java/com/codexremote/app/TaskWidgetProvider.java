package com.codexremote.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;
import org.json.JSONArray;
import org.json.JSONObject;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

public class TaskWidgetProvider extends AppWidgetProvider {
    public static final String ACTION_WIDGET_REFRESH = "com.codexremote.app.ACTION_WIDGET_REFRESH";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int id : appWidgetIds) {
            updateSingleWidget(context, appWidgetManager, id);
        }
        pollAndRefreshAsync(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent != null && ACTION_WIDGET_REFRESH.equals(intent.getAction())) {
            pollAndRefreshAsync(context);
        }
    }

    public static void updateAllWidgets(Context context) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        ComponentName cn = new ComponentName(context, TaskWidgetProvider.class);
        int[] ids = mgr.getAppWidgetIds(cn);
        if (ids == null || ids.length == 0) return;
        for (int id : ids) {
            updateSingleWidget(context, mgr, id);
        }
    }

    public static void pollAndRefreshAsync(Context context) {
        final Context appCtx = context.getApplicationContext();
        new Thread(() -> {
            try {
                String baseUrl = AgentNativePrefs.getBaseUrl(appCtx);
                String token = AgentNativePrefs.getToken(appCtx);
                JSONObject sessionsRes = AgentMonitorService.fetchJson(baseUrl + "/api/sessions", token);
                JSONObject approvalsRes = AgentMonitorService.fetchJson(baseUrl + "/api/approvals?state=pending", token);
                JSONObject snapshot = buildSnapshotFromApi(
                        true,
                        sessionsRes.optJSONArray("sessions"),
                        approvalsRes.optJSONArray("approvals")
                );
                AgentNativePrefs.saveWidgetSnapshot(appCtx, snapshot.toString());
            } catch (Exception e) {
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
                    AgentNativePrefs.saveWidgetSnapshot(appCtx, offline.toString());
                } catch (Exception ignored) {
                }
            }
            updateAllWidgets(appCtx);
        }).start();
    }

    public static JSONObject buildSnapshotFromApi(boolean connected, JSONArray sessions, JSONArray approvals) {
        JSONObject out = new JSONObject();
        int runningCount = 0;
        int totalCount = sessions != null ? sessions.length() : 0;
        int pendingCount = approvals != null ? approvals.length() : 0;

        JSONObject primary = null;
        if (sessions != null) {
            for (int i = 0; i < sessions.length(); i++) {
                JSONObject s = sessions.optJSONObject(i);
                if (s == null) continue;
                String st = s.optString("state", "idle");
                if ("running".equals(st) || "approval".equals(st)) {
                    runningCount++;
                    if (primary == null || "approval".equals(st)) {
                        primary = s;
                    }
                } else if (primary == null && !"archived".equals(st)) {
                    primary = s;
                }
            }
        }

        try {
            out.put("connected", connected);
            out.put("runningCount", runningCount);
            out.put("pendingCount", pendingCount);
            out.put("totalCount", totalCount);
            if (pendingCount > 0 && approvals != null && approvals.optJSONObject(0) != null) {
                JSONObject ap = approvals.optJSONObject(0);
                String cmd = ap.optString("command", "");
                String target = ap.optString("targetPath", "");
                out.put("primaryTitle", primary != null ? primary.optString("title", "等待权限审批") : "等待权限审批");
                out.put("primarySub", "待确认：" + (!cmd.isEmpty() ? cmd : target));
                out.put("primaryState", "approval");
            } else if (primary != null) {
                String st = primary.optString("state", "idle");
                String project = primary.optString("project", "codex");
                String stateLabel = "running".equals(st) ? "正在执行任务…"
                        : ("approval".equals(st) ? "等你确认" : "已完成 / 空闲");
                out.put("primaryTitle", primary.optString("title", "Codex 会话"));
                out.put("primarySub", project + " · " + stateLabel);
                out.put("primaryState", st);
            } else {
                out.put("primaryTitle", "暂无进行中任务");
                out.put("primarySub", "本机 Mac · 点击打开 Codex Remote");
                out.put("primaryState", "idle");
            }
            out.put("updatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {
        }
        return out;
    }

    private static void updateSingleWidget(Context context, AppWidgetManager mgr, int appWidgetId) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_task_monitor);

        boolean connected = false;
        int runningCount = 0;
        int pendingCount = 0;
        int totalCount = 0;
        String title = "Codex Remote";
        String sub = "点击打开同步宿主机任务";
        String state = "idle";
        long updatedAt = System.currentTimeMillis();

        String raw = AgentNativePrefs.getWidgetSnapshot(context);
        if (raw != null && !raw.isEmpty()) {
            try {
                JSONObject obj = new JSONObject(raw);
                connected = obj.optBoolean("connected", false);
                runningCount = obj.optInt("runningCount", 0);
                pendingCount = obj.optInt("pendingCount", 0);
                totalCount = obj.optInt("totalCount", 0);
                title = obj.optString("primaryTitle", title);
                sub = obj.optString("primarySub", sub);
                state = obj.optString("primaryState", state);
                updatedAt = obj.optLong("updatedAt", updatedAt);
            } catch (Exception ignored) {
            }
        }

        // Status dot & badge
        if (!connected) {
            views.setImageViewResource(R.id.widget_status_dot, R.drawable.widget_dot_gray);
            views.setTextViewText(R.id.widget_badge, "未连接");
            views.setTextColor(R.id.widget_badge, 0xFF6F6F6B);
        } else if (pendingCount > 0 || "approval".equals(state)) {
            views.setImageViewResource(R.id.widget_status_dot, R.drawable.widget_dot_amber);
            views.setTextViewText(R.id.widget_badge, "待审批 " + pendingCount);
            views.setTextColor(R.id.widget_badge, 0xFFB4661E);
        } else if (runningCount > 0 || "running".equals(state)) {
            views.setImageViewResource(R.id.widget_status_dot, R.drawable.widget_dot_green);
            views.setTextViewText(R.id.widget_badge, "运行中 " + runningCount);
            views.setTextColor(R.id.widget_badge, 0xFF2E8B57);
        } else {
            views.setImageViewResource(R.id.widget_status_dot, R.drawable.widget_dot_green);
            views.setTextViewText(R.id.widget_badge, "已连接");
            views.setTextColor(R.id.widget_badge, 0xFF2E8B57);
        }

        views.setTextViewText(R.id.widget_task_title, title);
        views.setTextViewText(R.id.widget_task_sub, sub);

        // Progress bar: animated indeterminate while running, 60% when waiting approval, 100% when idle, 0% when offline
        if (!connected) {
            views.setProgressBar(R.id.widget_progress, 100, 0, false);
        } else if ("running".equals(state) || (runningCount > 0 && pendingCount == 0)) {
            views.setProgressBar(R.id.widget_progress, 100, 50, true);
        } else if (pendingCount > 0 || "approval".equals(state)) {
            views.setProgressBar(R.id.widget_progress, 100, 65, false);
        } else {
            views.setProgressBar(R.id.widget_progress, 100, 100, false);
        }

        views.setTextViewText(
                R.id.widget_footer_left,
                "运行中 " + runningCount + " · 待审批 " + pendingCount + " · 会话 " + totalCount
        );
        String timeStr = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(updatedAt));
        views.setTextViewText(R.id.widget_footer_time, timeStr);

        // Tap card -> open app
        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(
                context,
                appWidgetId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        views.setOnClickPendingIntent(R.id.widget_root, openPi);

        // Tap refresh icon -> poll immediately
        Intent refreshIntent = new Intent(context, TaskWidgetProvider.class);
        refreshIntent.setAction(ACTION_WIDGET_REFRESH);
        PendingIntent refreshPi = PendingIntent.getBroadcast(
                context,
                appWidgetId + 5000,
                refreshIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        views.setOnClickPendingIntent(R.id.widget_refresh_btn, refreshPi);

        mgr.updateAppWidget(appWidgetId, views);
    }
}
