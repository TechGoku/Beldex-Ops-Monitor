package io.beldex.opsmonitor;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import androidx.browser.customtabs.CustomTabsCallback;

/**
 * Opens the monitor as a Trusted Web Activity (the browser's engine, full screen once the monitor
 * vouches for this app in /.well-known/assetlinks.json). A new installation is sent to the setup
 * screen first, and a locked app to the lock screen.
 *
 * Unlike a usual Trusted Web Activity the address is not fixed in the manifest: every owner
 * runs their own monitor, so it comes from {@link ServerStore}.
 */
public class LauncherActivity extends com.google.androidbrowserhelper.trusted.LauncherActivity {

    /** "https://monitor.example.com/", or null until the setup screen has been completed. */
    private Uri mServer;
    private boolean mLocked;

    /**
     * How the app's own screens open the monitor. The address is always put in the intent: the
     * library closes a second launcher that arrives without one while the first is still being
     * torn down, which is exactly what happens after the setup and lock screens.
     */
    static Intent openIntent(Context context, Uri page) {
        String origin = ServerStore.get(context);
        Uri target = page != null ? page : origin == null ? null : Uri.parse(origin + "/");
        return new Intent(context, LauncherActivity.class).setData(target);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        String origin = ServerStore.get(this);
        mServer = origin == null ? null : Uri.parse(origin + "/");
        mLocked = mServer != null && AppLock.needsUnlock(this);
        super.onCreate(savedInstanceState);
        if (isFinishing()) return;
        if (mServer == null) {
            startActivity(new Intent(this, SetupActivity.class).addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION));
        } else if (mLocked) {
            Uri page = getUrlForIntent(getIntent());
            startActivity(LockActivity.intent(this, null, isTrustedIntentUrl(page) ? page : null));
        } else {
            AppLock.touch();
            Shortcuts.publish(this);
            return;
        }
        finish();
    }

    @Override
    protected boolean shouldLaunchImmediately() {
        return mServer != null && !mLocked;
    }

    /** A link into the monitor (notification, verified app link) opens that page; anything else opens the dashboard. */
    @Override
    protected Uri getLaunchingUrl() {
        Uri fromIntent = getUrlForIntent(getIntent());
        return isTrustedIntentUrl(fromIntent) ? fromIntent : mServer;
    }

    @Override
    protected boolean isTrustedIntentUrl(Uri uri) {
        return uri != null && mServer != null && uri.isHierarchical()
                && ServerAddress.sameOrigin(uri.toString(), mServer.toString());
    }

    /**
     * The library's default callback ends the app when the browser reports that the page failed
     * to load or that the asset link could not be verified. A monitor must stay open while its
     * server is down or before asset links are set up, so those reports are ignored here; the
     * browser then simply shows its address bar or its own error page.
     */
    @Override
    protected CustomTabsCallback getCustomTabsCallback() {
        return new CustomTabsCallback();
    }
}
