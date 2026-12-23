package com.codexremote.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;

public final class ApprovalNotificationHelper {
    public static final String CHANNEL_APPROVALS = "codex_approvals";
    public static final String CHANNEL_MONITOR = "codex_monitor";

    private ApprovalNotificationHelper() {}

    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        NotificationChannel approvalCh = new NotificationChannel(
                CHANNEL_APPROVALS,
                "Codex 权限审批通知",
                NotificationManager.IMPORTANCE_HIGH
        );
        approvalCh.setDescription("收到 Codex 命令或文件权限审批时弹出，支持直接点击运行或拒绝");
        approvalCh.enableVibration(true);
        nm.createNotificationChannel(approvalCh);

        NotificationChannel monitorCh = new NotificationChannel(
                CHANNEL_MONITOR,
                "Codex 后台任务监听",
                NotificationManager.IMPORTANCE_MIN
        );
        monitorCh.setDescription("保持后台接收审批通知与刷新桌面小组件");
        monitorCh.setShowBadge(false);
        nm.createNotificationChannel(monitorCh);
    }

    public static int notifIdForApproval(String approvalId) {
        return 20000 + Math.abs((approvalId == null ? "" : approvalId).hashCode() % 10000);
    }

    public static void showApprovalNotification(
            Context ctx,
            String approvalId,
            String title,
            String commandOrPath,
            String reason,
            String risk
    ) {
        ensureChannels(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int notifId = notifIdForApproval(approvalId);

        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentPi = PendingIntent.getActivity(
                ctx,
                notifId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent approveIntent = new Intent(ctx, ApprovalActionReceiver.class);
        approveIntent.setAction(ApprovalActionReceiver.ACTION_APPROVE);
        approveIntent.putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, approvalId);
        approveIntent.putExtra(ApprovalActionReceiver.EXTRA_NOTIF_ID, notifId);
        PendingIntent approvePi = PendingIntent.getBroadcast(
                ctx,
                notifId * 2,
                approveIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent rejectIntent = new Intent(ctx, ApprovalActionReceiver.class);
        rejectIntent.setAction(ApprovalActionReceiver.ACTION_REJECT);
        rejectIntent.putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, approvalId);
        rejectIntent.putExtra(ApprovalActionReceiver.EXTRA_NOTIF_ID, notifId);
        PendingIntent rejectPi = PendingIntent.getBroadcast(
                ctx,
                notifId * 2 + 1,
                rejectIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String riskPrefix = "high".equalsIgnoreCase(risk) ? "[高危] " : "";
        String notifTitle = riskPrefix + (title != null && !title.isEmpty() ? title : "Codex 请求权限确认");
        String body = (commandOrPath != null && !commandOrPath.isEmpty()) ? commandOrPath : reason;
        String bigText = body;
        if (reason != null && !reason.isEmpty() && !reason.equals(body)) {
            bigText = body + "\n" + reason;
        }

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_APPROVALS)
                .setSmallIcon(R.mipmap.ic_launcher_foreground)
                .setContentTitle(notifTitle)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(bigText))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)
                .setContentIntent(contentPi)
                .addAction(0, "运行", approvePi)
                .addAction(0, "拒绝", rejectPi);

        nm.notify(notifId, builder.build());
    }

    public static void cancelApprovalNotification(Context ctx, String approvalId) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.cancel(notifIdForApproval(approvalId));
        }
    }
}
