package io.beldex.opsmonitor;

import android.net.Uri;

import com.google.androidbrowserhelper.trusted.ManageDataLauncherActivity;

/**
 * Behind the library's "Site Settings" shortcut: opens the browser's settings (notifications,
 * permissions, stored data) for the monitor this app is connected to.
 */
public class ManageDataActivity extends ManageDataLauncherActivity {

    @Override
    protected Uri getDefaultUrlForManagingSpace() {
        String origin = ServerStore.get(this);
        return origin == null ? null : Uri.parse(origin + "/");
    }

    /** An out-of-date browser must not take the app down with it. */
    @Override
    protected void onError(RuntimeException e) {
        finish();
    }
}
