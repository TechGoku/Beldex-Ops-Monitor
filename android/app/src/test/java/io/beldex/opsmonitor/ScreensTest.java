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

import java.util.ArrayList;
import java.util.List;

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
