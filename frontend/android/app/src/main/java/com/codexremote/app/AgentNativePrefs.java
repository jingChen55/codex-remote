package com.codexremote.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;

public final class AgentNativePrefs {
    private static final String PREF_NAME = "codex_remote_native";
    private static final String KEY_BASE_URL = "base_url";
    private static final String KEY_LAN_URLS = "lan_urls";
    private static final String KEY_TUNNEL_URL = "tunnel_url";
    private static final String KEY_TOKEN = "token";
    private static final String KEY_DEVICE_LABEL = "device_label";
    private static final String KEY_WIDGET_JSON = "widget_json";

    private AgentNativePrefs() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    public static void saveConnection(Context ctx, String baseUrl, String token, String deviceLabel) {
        String cleanUrl = baseUrl == null ? "" : baseUrl.trim().replaceAll("/+$", "");
        if (cleanUrl.isEmpty()) {
            cleanUrl = "http://127.0.0.1:7681";
        }
        prefs(ctx)
                .edit()
                .putString(KEY_BASE_URL, cleanUrl)
                .putString(KEY_TOKEN, token == null ? "" : token.trim())
                .putString(KEY_DEVICE_LABEL, deviceLabel == null ? "" : deviceLabel.trim())
                .apply();
    }

    public static void saveRoutes(Context ctx, String activeUrl, String lanCsv, String tunnelUrl, String token, String deviceLabel) {
        String cleanActive = activeUrl == null ? "" : activeUrl.trim().replaceAll("/+$", "");
        if (cleanActive.isEmpty()) {
            cleanActive = "http://127.0.0.1:7681";
        }
        prefs(ctx)
                .edit()
                .putString(KEY_BASE_URL, cleanActive)
                .putString(KEY_LAN_URLS, lanCsv == null ? "" : lanCsv.trim())
                .putString(KEY_TUNNEL_URL, tunnelUrl == null ? "" : tunnelUrl.trim().replaceAll("/+$", ""))
                .putString(KEY_TOKEN, token == null ? "" : token.trim())
                .putString(KEY_DEVICE_LABEL, deviceLabel == null ? "" : deviceLabel.trim())
                .apply();
    }

    public static void setActiveBaseUrl(Context ctx, String baseUrl) {
        if (baseUrl == null || baseUrl.trim().isEmpty()) return;
        prefs(ctx).edit().putString(KEY_BASE_URL, baseUrl.trim().replaceAll("/+$", "")).apply();
    }

    public static String[] getLanUrls(Context ctx) {
        String raw = prefs(ctx).getString(KEY_LAN_URLS, "");
        if (raw == null || raw.trim().isEmpty()) return new String[0];
        String[] parts = raw.split(",");
        java.util.List<String> out = new java.util.ArrayList<>();
        for (String p : parts) {
            String t = p.trim().replaceAll("/+$", "");
            if (!t.isEmpty()) out.add(t);
        }
        return out.toArray(new String[0]);
    }

    public static String getTunnelUrl(Context ctx) {
        String u = prefs(ctx).getString(KEY_TUNNEL_URL, "");
        return u == null ? "" : u.trim().replaceAll("/+$", "");
    }

    public static String getBaseUrl(Context ctx) {
        String url = prefs(ctx).getString(KEY_BASE_URL, "http://127.0.0.1:7681");
        if (url == null || url.trim().isEmpty()) {
            return "http://127.0.0.1:7681";
        }
        return url.trim().replaceAll("/+$", "");
    }

    public static String getToken(Context ctx) {
        String t = prefs(ctx).getString(KEY_TOKEN, "");
        return t == null ? "" : t.trim();
    }

    public static String getDeviceLabel(Context ctx) {
        String saved = prefs(ctx).getString(KEY_DEVICE_LABEL, "");
        if (saved != null && !saved.trim().isEmpty()) {
            return saved.trim();
        }
        return resolveRealDeviceName(ctx);
    }

    public static void saveWidgetSnapshot(Context ctx, String json) {
        if (json == null) return;
        prefs(ctx).edit().putString(KEY_WIDGET_JSON, json).apply();
    }

    public static String getWidgetSnapshot(Context ctx) {
        return prefs(ctx).getString(KEY_WIDGET_JSON, "");
    }

    public static String resolveRealDeviceName(Context ctx) {
        try {
            String deviceName = Settings.Global.getString(ctx.getContentResolver(), Settings.Global.DEVICE_NAME);
            if (deviceName != null && !deviceName.trim().isEmpty()) {
                return deviceName.trim();
            }
        } catch (Exception ignored) {
        }
        String manufacturer = Build.MANUFACTURER != null ? Build.MANUFACTURER.trim() : "";
        String model = Build.MODEL != null ? Build.MODEL.trim() : "";
        if (!model.isEmpty()) {
            if (!manufacturer.isEmpty() && !model.toLowerCase().startsWith(manufacturer.toLowerCase())) {
                String capMfg = manufacturer.substring(0, 1).toUpperCase() + manufacturer.substring(1);
                return capMfg + " " + model;
            }
            return model;
        }
        return "Android";
    }
}
