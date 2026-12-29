package io.beldex.opsmonitor;

import android.content.Context;
import android.content.SharedPreferences;

/** Remembers which monitor this app opens. */
final class ServerStore {
    private static final String PREFS = "opsmonitor_server";
    private static final String KEY_ORIGIN = "origin";

    private ServerStore() {}

    /**
     * The origin to open ("https://monitor.example.com"): the one chosen on the setup screen,
     * else the one the app was built for (-PmonitorHost), else null.
     */
    static String get(Context context) {
        String saved = normalise(prefs(context).getString(KEY_ORIGIN, null));
        return saved != null ? saved : normalise(BuildConfig.DEFAULT_ORIGIN);
    }

    static void set(Context context, String origin) {
        prefs(context).edit().putString(KEY_ORIGIN, origin).apply();
    }

    private static String normalise(String value) {
        if (value == null || value.isEmpty()) return null;
        try {
            return ServerAddress.parse(value).origin;
        } catch (ServerAddress.InvalidAddressException e) {
            return null;
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
