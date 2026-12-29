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
            startActivity(LockActivity.intent(this, null, getUrlForIntent(getIntent())));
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
        Uri page = getUrlForIntent(getIntent());
        return page != null ? page : mServer;
    }

    /**
     * The page a link asks for, rebuilt on the chosen address: only the path, query and fragment
     * are taken from the link, and only when it is an http(s) link to that very address. Null for
     * everything else.
     *
     * What reaches the browser is therefore never the text another app sent. A link whose host
     * merely reads like the monitor's cannot be passed on, and neither can a form for which
     * Android finds no browser ("HTTPS://", no scheme at all), which would end the app.
     */
    @Override
    protected Uri getUrlForIntent(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        if (!isTrustedIntentUrl(link)) return null;
        String path = link.getEncodedPath();
        return mServer.buildUpon()
                .encodedPath(path == null || path.isEmpty() ? "/" : path)
                .encodedQuery(link.getEncodedQuery())
                .encodedFragment(link.getEncodedFragment())
                .build();
    }

    @Override
    protected boolean isTrustedIntentUrl(Uri uri) {
        if (uri == null || mServer == null) return false;
        String scheme = uri.getScheme(); // exactly as written: Android matches schemes case-sensitively
        return ("https".equals(scheme) || "http".equals(scheme))
                && ServerAddress.sameOrigin(uri.toString(), mServer.toString());
    }

    /**
     * Data the library will not pass on to the browser (a file or share it holds no permission
     * for) is dropped. The library's own version of this ends a debuggable build at that point,
     * to make a developer look; here it would let any other app end this one with one intent.
     */
    @Override
    protected void reportRejection(String message, RejectionOutcome outcome) {
        // Dropped without a word, as in a release build. Nothing is logged: the text names the link.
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
