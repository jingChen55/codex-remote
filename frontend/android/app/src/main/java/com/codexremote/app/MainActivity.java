package com.codexremote.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import androidx.activity.EdgeToEdge;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {
    private static final int REQ_PERMISSIONS = 1001;

    private class DeviceInfoBridge {
        @JavascriptInterface
        public String getDeviceName() {
            return AgentNativePrefs.resolveRealDeviceName(MainActivity.this);
        }
    }

    private class NativeControlBridge {
        @JavascriptInterface
        public void syncConnection(String baseUrl, String token, String deviceLabel) {
            AgentNativePrefs.saveConnection(MainActivity.this, baseUrl, token, deviceLabel);
            AgentMonitorService.ensureStarted(MainActivity.this);
            TaskWidgetProvider.pollAndRefreshAsync(MainActivity.this);
        }

        @JavascriptInterface
        public void syncRoutes(String activeUrl, String lanCsv, String tunnelUrl, String token, String deviceLabel) {
            AgentNativePrefs.saveRoutes(MainActivity.this, activeUrl, lanCsv, tunnelUrl, token, deviceLabel);
            AgentMonitorService.ensureStarted(MainActivity.this);
            TaskWidgetProvider.pollAndRefreshAsync(MainActivity.this);
        }

        @JavascriptInterface
        public void updateWidgetSnapshot(String jsonStr) {
            AgentNativePrefs.saveWidgetSnapshot(MainActivity.this, jsonStr);
            TaskWidgetProvider.updateAllWidgets(MainActivity.this);
        }

        @JavascriptInterface
        public void cancelApprovalNotification(String approvalId) {
            ApprovalNotificationHelper.cancelApprovalNotification(MainActivity.this, approvalId);
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        ApprovalNotificationHelper.ensureChannels(this);

        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().addJavascriptInterface(new DeviceInfoBridge(), "AndroidDeviceInfo");
            getBridge().getWebView().addJavascriptInterface(new NativeControlBridge(), "AndroidNativeBridge");
        }

        List<String> toRequest = new ArrayList<>();
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                != PackageManager.PERMISSION_GRANTED) {
            toRequest.add(Manifest.permission.CAMERA);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            toRequest.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!toRequest.isEmpty()) {
            ActivityCompat.requestPermissions(this, toRequest.toArray(new String[0]), REQ_PERMISSIONS);
        }

        AgentMonitorService.ensureStarted(this);
    }
}
