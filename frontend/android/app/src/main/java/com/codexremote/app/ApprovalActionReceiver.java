package com.codexremote.app;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;
import org.json.JSONObject;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class ApprovalActionReceiver extends BroadcastReceiver {
    public static final String ACTION_APPROVE = "com.codexremote.app.ACTION_APPROVE";
    public static final String ACTION_REJECT = "com.codexremote.app.ACTION_REJECT";
    public static final String EXTRA_APPROVAL_ID = "approval_id";
    public static final String EXTRA_NOTIF_ID = "notif_id";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!ACTION_APPROVE.equals(action) && !ACTION_REJECT.equals(action)) return;

        String approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID);
        int notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1);
        if (approvalId == null || approvalId.isEmpty()) return;

        final String decision = ACTION_APPROVE.equals(action) ? "approved" : "rejected";
        final PendingResult pendingResult = goAsync();
        final Context appCtx = context.getApplicationContext();

        // Dismiss the notification immediately for instant responsiveness.
        NotificationManager nm = (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null && notifId >= 0) {
            nm.cancel(notifId);
        }

        new Thread(() -> {
            boolean ok = false;
            String errMsg = "";
            try {
                String baseUrl = AgentNativePrefs.getBaseUrl(appCtx);
                String token = AgentNativePrefs.getToken(appCtx);
                String actor = AgentNativePrefs.getDeviceLabel(appCtx);

                URL url = new URL(baseUrl + "/api/approvals/" + approvalId + "/decide");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(6000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                if (!token.isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + token);
                }

                JSONObject payload = new JSONObject();
                payload.put("decision", decision);
                payload.put("actor", actor);
                payload.put("requestId", "notif_" + approvalId + "_" + System.currentTimeMillis());

                byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body);
                }
                int code = conn.getResponseCode();
                ok = code >= 200 && code < 300;
                if (!ok) {
                    errMsg = "HTTP " + code;
                }
                conn.disconnect();
            } catch (Exception e) {
                errMsg = e.getMessage() != null ? e.getMessage() : "网络异常";
            }

            // Refresh home screen widget immediately after decision.
            TaskWidgetProvider.pollAndRefreshAsync(appCtx);

            final boolean success = ok;
            final String finalErr = errMsg;
            new Handler(Looper.getMainLooper()).post(() -> {
                String msg = success
                        ? ("approved".equals(decision) ? "Codex Remote：已批准运行" : "Codex Remote：已拒绝执行")
                        : ("Codex Remote：操作失败（" + finalErr + "）");
                Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show();
            });
            pendingResult.finish();
        }).start();
    }
}
