package io.beldex.opsmonitor;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

import androidx.appcompat.widget.SwitchCompat;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;

import java.net.InetAddress;
import java.net.ServerSocket;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;

/** The native screens, inflated with their real layouts and themes, and the routing between them. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 26)
public class ScreensTest {
    private Context mContext;
    private final List<ActivityController<?>> mStarted = new ArrayList<>();

    @Before public void setUp() {
        mContext = RuntimeEnvironment.getApplication();
    }

    /** The library counts its living launcher activities, so each test tidies up after itself. */
    @After public void tearDown() {
        for (ActivityController<?> controller : mStarted) controller.destroy();
    }

    private LauncherActivity launch(Uri data) {
        Intent intent = new Intent(mContext, LauncherActivity.class)
                .setData(data)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ActivityController<LauncherActivity> controller = Robolectric.buildActivity(LauncherActivity.class, intent);
        mStarted.add(controller);
        return controller.create().get();
    }

    private SetupActivity openSetup() {
        ActivityController<SetupActivity> controller = Robolectric.buildActivity(SetupActivity.class);
        mStarted.add(controller);
        return controller.setup().get();
    }

    private static String text(SetupActivity activity, int id) {
        return ((TextView) activity.findViewById(id)).getText().toString();
    }

    /** Lets the check finish on its own thread and its answer arrive on the main one. */
    private static void waitFor(Callable<Boolean> condition) throws Exception {
        long deadline = System.currentTimeMillis() + 15_000;
        while (true) {
            shadowOf(Looper.getMainLooper()).idle();
            if (condition.call()) return;
            if (System.currentTimeMillis() > deadline) throw new AssertionError("timed out");
            Thread.sleep(20);
        }
    }

    /** A port on this machine where nothing listens. */
    private static int closedPort() throws Exception {
        try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            return socket.getLocalPort();
        }
    }

    @Test public void aNewInstallationGoesToTheSetupScreen() {
        assertNull(ServerStore.get(mContext));
        LauncherActivity launcher = launch(null);
        Intent next = shadowOf(launcher).getNextStartedActivity();
        assertNotNull(next);
        assertEquals(SetupActivity.class.getName(), next.getComponent().getClassName());
        assertTrue(launcher.isFinishing());
    }

    @Test public void theSetupScreenExplainsWhatIsWrongWithAnAddress() {
        SetupActivity setup = openSetup();
        assertTrue((setup.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
        assertEquals(mContext.getString(R.string.setup_subtitle), text(setup, R.id.setup_subtitle));
        assertEquals(View.GONE, setup.findViewById(R.id.setup_keep).getVisibility());

        EditText address = setup.findViewById(R.id.setup_address);
        Button connect = setup.findViewById(R.id.setup_connect);

        connect.performClick();
        assertEquals(mContext.getString(R.string.error_empty), text(setup, R.id.setup_status));

        address.setText("http://monitor.example.com");
        assertEquals(View.GONE, setup.findViewById(R.id.setup_status_row).getVisibility());
        connect.performClick();
        assertEquals(mContext.getString(R.string.error_https_required), text(setup, R.id.setup_status));

        address.setText("not an address");
        connect.performClick();
        assertEquals(mContext.getString(R.string.error_not_an_address), text(setup, R.id.setup_status));

        // Plain http on a private network: warned first, nothing saved or contacted yet.
        address.setText("http://192.168.1.20:8787");
        connect.performClick();
        assertEquals(mContext.getString(R.string.warn_unencrypted, "http://192.168.1.20:8787"), text(setup, R.id.setup_status));
        assertEquals(mContext.getString(R.string.setup_connect_unencrypted), connect.getText().toString());
        assertTrue(connect.isEnabled());
        assertNull(ServerStore.get(mContext));

        // Editing the address withdraws the confirmation.
        address.setText("http://192.168.1.21:8787");
        assertEquals(mContext.getString(R.string.setup_connect), connect.getText().toString());
    }

    @Test public void withoutAScreenLockTheAppLockIsOffAndSaysWhy() {
        SetupActivity setup = openSetup();
        SwitchCompat lock = setup.findViewById(R.id.setup_lock);
        assertFalse(AppLock.isAvailable(mContext));
        assertFalse(lock.isEnabled());
        assertFalse(lock.isChecked());
        assertEquals(mContext.getString(R.string.lock_switch_unavailable), text(setup, R.id.setup_lock_hint));
        assertFalse(AppLock.needsUnlock(mContext));
    }

    @Test public void aConfiguredAppOpensTheMonitorAndOnlyItsOwnLinks() {
        ServerStore.set(mContext, "https://monitor.example.com");
        assertEquals("https://monitor.example.com", ServerStore.get(mContext));

        LauncherActivity home = launch(null);
        assertEquals(Uri.parse("https://monitor.example.com/"), home.getLaunchingUrl());
        Intent next = shadowOf(home).getNextStartedActivity();
        assertTrue(next == null || next.getComponent() == null
                || !SetupActivity.class.getName().equals(next.getComponent().getClassName()));

        Uri alerts = Uri.parse("https://monitor.example.com/#/alerts");
        LauncherActivity deep = launch(alerts);
        assertEquals(alerts, deep.getLaunchingUrl());

        Uri foreign = Uri.parse("https://evil.example/#/alerts");
        LauncherActivity other = launch(foreign);
        assertEquals(Uri.parse("https://monitor.example.com/"), other.getLaunchingUrl());
    }

    /** What another app (or a link) puts in the intent is never what the browser is given. */
    @Test public void aLinkIsRebuiltOnTheChosenAddressOrDropped() {
        ServerStore.set(mContext, "https://monitor.example.com");
        Uri home = Uri.parse("https://monitor.example.com/");

        // Forms Android finds no browser for: starting one with them would end the app.
        assertEquals(home, launch(Uri.parse("monitor.example.com/x")).getLaunchingUrl());
        assertEquals(home, launch(Uri.parse("HTTPS://monitor.example.com/x")).getLaunchingUrl());
        // Another spelling of the same address: the page is kept, the spelling is not.
        assertEquals(Uri.parse("https://monitor.example.com/x?y=1#/z"),
                launch(Uri.parse("https://MONITOR.example.com:443/x?y=1#/z")).getLaunchingUrl());
        assertEquals(home, launch(Uri.parse("https://monitor.example.com")).getLaunchingUrl());
        assertEquals(home, launch(Uri.parse("https://monitor.example.com.evil.example/")).getLaunchingUrl());
        assertEquals(home, launch(Uri.parse("http://monitor.example.com/x")).getLaunchingUrl());
        assertEquals(home, launch(Uri.parse("javascript://monitor.example.com/%0aalert(1)")).getLaunchingUrl());
        // A file this app was given no permission for: dropped, and the app stays up (the library
        // would end a debuggable build here).
        assertEquals(home, launch(Uri.parse("content://someone.elses.files/secret.txt")).getLaunchingUrl());

        // "ß" is "ss" to Android's conversion but not to a browser, which would open another site.
        ServerStore.set(mContext, "https://ops.strasse.de");
        assertEquals(Uri.parse("https://ops.strasse.de/"),
                launch(Uri.parse("https://ops.stra\u00dfe.de/x")).getLaunchingUrl());

        // "010" is ten here and eight (octal) to a browser.
        ServerStore.set(mContext, "http://192.168.10.20:8787");
        assertEquals(Uri.parse("http://192.168.10.20:8787/x"),
                launch(Uri.parse("http://192.168.010.20:8787/x")).getLaunchingUrl());
    }

    @Test public void aFailedCheckCanBeOverruledForThatAddressOnly() throws Exception {
        SetupActivity setup = openSetup();
        EditText address = setup.findViewById(R.id.setup_address);
        Button connect = setup.findViewById(R.id.setup_connect);
        Button anyway = setup.findViewById(R.id.setup_use_anyway);
        View hint = setup.findViewById(R.id.setup_use_anyway_hint);
        assertEquals(View.GONE, anyway.getVisibility());
        assertEquals(View.GONE, hint.getVisibility());

        // An address that is not one gets no such offer.
        address.setText("not an address");
        connect.performClick();
        assertEquals(View.GONE, anyway.getVisibility());

        String origin = "http://127.0.0.1:" + closedPort();
        address.setText(origin);
        connect.performClick(); // warned: not encrypted
        assertEquals(View.GONE, anyway.getVisibility());
        connect.performClick(); // checked: nothing answers there
        waitFor(() -> anyway.getVisibility() == View.VISIBLE);
        assertEquals(View.VISIBLE, hint.getVisibility());
        assertEquals(mContext.getString(R.string.error_no_answer, origin), text(setup, R.id.setup_status));
        assertTrue(connect.isEnabled());
        assertNull(ServerStore.get(mContext));

        // Editing the address withdraws the offer: it was made for the address that was checked.
        address.setText(origin + "1");
        assertEquals(View.GONE, anyway.getVisibility());
        assertEquals(View.GONE, hint.getVisibility());
        anyway.performClick();
        assertNull(ServerStore.get(mContext));

        address.setText(origin);
        connect.performClick();
        connect.performClick();
        waitFor(() -> anyway.getVisibility() == View.VISIBLE);
        anyway.performClick();
        assertEquals(origin, ServerStore.get(mContext));
        Intent next = shadowOf(setup).getNextStartedActivity();
        assertEquals(LauncherActivity.class.getName(), next.getComponent().getClassName());
        assertEquals(Uri.parse(origin + "/"), next.getData());
        assertTrue(setup.isFinishing());
    }

    /** The messages after a failed check say what to do next. Built without a network, from the outcomes. */
    @Test public void failedChecksSayWhatToTryNext() throws Exception {
        SetupActivity setup = openSetup();

        // "192.168.1.20:8787" without a scheme is tried with https; such a monitor often has none.
        ServerAddress bare = ServerAddress.parse("192.168.1.20:8787");
        String hint = " " + mContext.getString(R.string.hint_try_http, "http://192.168.1.20:8787");
        assertEquals(mContext.getString(R.string.error_not_https, "https://192.168.1.20:8787") + hint,
                setup.messageFor(bare, new ServerCheck.Result(ServerCheck.Outcome.NOT_HTTPS, null)));
        assertEquals(mContext.getString(R.string.error_no_answer, "https://192.168.1.20:8787") + hint,
                setup.messageFor(bare, new ServerCheck.Result(ServerCheck.Outcome.NO_ANSWER, null)));
        // This test runs as Android 8: no TLS 1.3 of its own, and the message says so.
        assertEquals(mContext.getString(R.string.error_tls, "192.168.1.20", "TLS version not supported")
                        + " " + mContext.getString(R.string.error_tls_old_android) + hint,
                setup.messageFor(bare, new ServerCheck.Result(ServerCheck.Outcome.TLS, "TLS version not supported")));

        // https typed on purpose: only an unencrypted answer makes http the thing to try.
        ServerAddress typed = ServerAddress.parse("https://192.168.1.20:8787");
        assertEquals(mContext.getString(R.string.error_not_https, "https://192.168.1.20:8787") + hint,
                setup.messageFor(typed, new ServerCheck.Result(ServerCheck.Outcome.NOT_HTTPS, null)));
        assertEquals(mContext.getString(R.string.error_no_answer, "https://192.168.1.20:8787"),
                setup.messageFor(typed, new ServerCheck.Result(ServerCheck.Outcome.NO_ANSWER, null)));

        // A public address may not use http at all, and a refused certificate is not a missing https.
        ServerAddress out = ServerAddress.parse("monitor.example.com");
        assertEquals(mContext.getString(R.string.error_not_https, "https://monitor.example.com"),
                setup.messageFor(out, new ServerCheck.Result(ServerCheck.Outcome.NOT_HTTPS, null)));
        assertEquals(mContext.getString(R.string.error_certificate, "monitor.example.com"),
                setup.messageFor(out, new ServerCheck.Result(ServerCheck.Outcome.CERTIFICATE, null)));
        assertEquals(mContext.getString(R.string.error_certificate, "192.168.1.20"),
                setup.messageFor(bare, new ServerCheck.Result(ServerCheck.Outcome.CERTIFICATE, null)));

        // A name browsers read differently is not guessed at.
        EditText address = setup.findViewById(R.id.setup_address);
        address.setText("stra\u00dfe.example");
        ((Button) setup.findViewById(R.id.setup_connect)).performClick();
        assertEquals(mContext.getString(R.string.error_ambiguous_name), text(setup, R.id.setup_status));
        assertEquals(View.GONE, setup.findViewById(R.id.setup_use_anyway).getVisibility());
    }

    @Test public void settingsLeftOpenAreLockedAgain() {
        ServerStore.set(mContext, "https://monitor.example.com");
        shadowOf((KeyguardManager) mContext.getSystemService(Context.KEYGUARD_SERVICE)).setIsDeviceSecure(true);
        AppLock.markUnlocked();

        ActivityController<SetupActivity> controller = Robolectric.buildActivity(SetupActivity.class);
        mStarted.add(controller);
        SetupActivity settings = controller.setup().get();
        assertNull(shadowOf(settings).getNextStartedActivity());

        // Away for a moment: nothing is asked.
        controller.pause().stop();
        controller.restart().resume();
        assertNull(shadowOf(settings).getNextStartedActivity());
        assertFalse(settings.isFinishing());

        // Away for long (here: as after the app was restarted): the lock comes first.
        controller.pause().stop();
        AppLock.lockForTesting();
        controller.restart();
        Intent gate = shadowOf(settings).getNextStartedActivity();
        assertEquals(LockActivity.class.getName(), gate.getComponent().getClassName());
        assertEquals(LockActivity.THEN_SETTINGS, gate.getStringExtra(LockActivity.EXTRA_THEN));
        assertTrue(settings.isFinishing());
    }

    @Test public void backOnTheLockScreenClosesIt() {
        ServerStore.set(mContext, "https://monitor.example.com");
        shadowOf((KeyguardManager) mContext.getSystemService(Context.KEYGUARD_SERVICE)).setIsDeviceSecure(true);
        AppLock.lockForTesting();
        ActivityController<LockActivity> controller =
                Robolectric.buildActivity(LockActivity.class, LockActivity.intent(mContext, null, null));
        mStarted.add(controller);
        LockActivity lock = controller.setup().get();
        assertFalse(lock.isFinishing());
        lock.getOnBackPressedDispatcher().onBackPressed();
        // Alone in its task: closed, and the monitor was not opened.
        assertTrue(lock.isFinishing());
        Intent started = shadowOf(lock).getNextStartedActivity();
        assertTrue(started == null || !LauncherActivity.class.getName().equals(
                started.getComponent() == null ? null : started.getComponent().getClassName()));
    }

    @Test public void appSettingsShowTheCurrentServer() {
        ServerStore.set(mContext, "https://monitor.example.com");
        SetupActivity settings = openSetup();
        assertEquals(mContext.getString(R.string.settings_subtitle), text(settings, R.id.setup_subtitle));
        assertEquals("https://monitor.example.com", text(settings, R.id.setup_address));
        Button keep = settings.findViewById(R.id.setup_keep);
        assertEquals(View.VISIBLE, keep.getVisibility());
        assertEquals(mContext.getString(R.string.setup_keep_current, "monitor.example.com"), keep.getText().toString());

        keep.performClick();
        Intent next = shadowOf(settings).getNextStartedActivity();
        assertEquals(LauncherActivity.class.getName(), next.getComponent().getClassName());
        assertEquals(Uri.parse("https://monitor.example.com/"), next.getData());
        assertTrue(settings.isFinishing());
    }

    @Test public void anUnlockedLockScreenPassesTheLinkOn() {
        ServerStore.set(mContext, "https://monitor.example.com");
        Uri alerts = Uri.parse("https://monitor.example.com/#/alerts");
        ActivityController<LockActivity> controller =
                Robolectric.buildActivity(LockActivity.class, LockActivity.intent(mContext, null, alerts));
        mStarted.add(controller);
        LockActivity lock = controller.setup().get();
        assertTrue((lock.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
        // No screen lock on the test device, so there is nothing to ask for.
        Intent next = shadowOf(lock).getNextStartedActivity();
        assertEquals(LauncherActivity.class.getName(), next.getComponent().getClassName());
        assertEquals(alerts, next.getData());
        assertTrue(lock.isFinishing());
    }

    @Test public void aLockedAppAsksBeforeTheMonitorOrItsSettingsOpen() {
        ServerStore.set(mContext, "https://monitor.example.com");
        shadowOf((KeyguardManager) mContext.getSystemService(Context.KEYGUARD_SERVICE)).setIsDeviceSecure(true);
        assertTrue(AppLock.isAvailable(mContext));
        assertTrue("on by default", AppLock.isEnabled(mContext));
        AppLock.lockForTesting();
        assertTrue(AppLock.needsUnlock(mContext));

        Uri alerts = Uri.parse("https://monitor.example.com/#/alerts");
        LauncherActivity launcher = launch(alerts);
        Intent next = shadowOf(launcher).getNextStartedActivity();
        assertEquals(LockActivity.class.getName(), next.getComponent().getClassName());
        assertEquals(alerts, next.getData());
        assertTrue(launcher.isFinishing());

        SetupActivity settings = openSetup();
        Intent gate = shadowOf(settings).getNextStartedActivity();
        assertEquals(LockActivity.class.getName(), gate.getComponent().getClassName());
        assertEquals(LockActivity.THEN_SETTINGS, gate.getStringExtra(LockActivity.EXTRA_THEN));
        assertTrue(settings.isFinishing());

        // The lock screen hands over to Android (here, with no fingerprint enrolled, its PIN screen)
        // and stays put until Android confirms the owner.
        ActivityController<LockActivity> controller =
                Robolectric.buildActivity(LockActivity.class, LockActivity.intent(mContext, null, null));
        mStarted.add(controller);
        LockActivity lock = controller.setup().get();
        Intent asked = shadowOf(lock).getNextStartedActivity();
        assertEquals("android.app.action.CONFIRM_DEVICE_CREDENTIAL", asked.getAction());
        assertNull(shadowOf(lock).getNextStartedActivity());
        assertFalse(lock.isFinishing());

        // Unlocked: straight through, and switching the lock off needs no further prompt.
        AppLock.markUnlocked();
        assertFalse(AppLock.needsUnlock(mContext));
        SetupActivity open = openSetup();
        SwitchCompat toggle = open.findViewById(R.id.setup_lock);
        assertTrue(toggle.isEnabled());
        assertTrue(toggle.isChecked());
        toggle.setChecked(false);
        assertFalse(AppLock.isSwitchedOn(mContext));
        AppLock.lockForTesting();
        assertFalse(AppLock.needsUnlock(mContext));
    }

    @Test public void aStoredAddressThatIsNotOneIsIgnored() {
        ServerStore.set(mContext, "javascript:alert(1)");
        assertNull(ServerStore.get(mContext));
    }
}
