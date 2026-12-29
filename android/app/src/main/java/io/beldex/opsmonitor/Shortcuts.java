package io.beldex.opsmonitor;

import android.content.Context;
import android.content.Intent;

import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.graphics.drawable.IconCompat;

/** The "Change server" entry shown when the app icon is long-pressed (Android 7.1 and later). */
final class Shortcuts {
    private static final String CHANGE_SERVER_ID = "change_server";

    private Shortcuts() {}

    static void publish(Context context) {
        try {
            Intent intent = new Intent(context, SetupActivity.class)
                    .setAction(SetupActivity.ACTION_CHANGE_SERVER)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            ShortcutInfoCompat shortcut = new ShortcutInfoCompat.Builder(context, CHANGE_SERVER_ID)
                    .setShortLabel(context.getString(R.string.shortcut_change_server))
                    .setLongLabel(context.getString(R.string.shortcut_change_server_long))
                    .setIcon(IconCompat.createWithResource(context, R.drawable.ic_shortcut_change_server))
                    .setIntent(intent)
                    .setRank(1)
                    .build();
            // Pushed, not set: the library keeps a "Site Settings" shortcut of its own.
            ShortcutManagerCompat.pushDynamicShortcut(context, shortcut);
        } catch (RuntimeException e) {
            // Launchers without shortcut support, or a rate limit: the app works without it.
        }
    }
}
