package io.beldex.opsmonitor;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.SystemClock;

import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricManager.Authenticators;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

/**
 * Optional lock in front of the monitor: fingerprint, face, or the phone's own PIN / pattern.
 *
 * Android does the checking; this app stores nothing but "lock on / off" and remembers, in
 * memory only, when it was last unlocked. So the lock is asked for after every cold start and
 * when the app is opened more than {@link #GRACE_MS} after it was last opened.
 *
 * What it cannot do: once the browser shows the dashboard, that screen belongs to the browser.
 * Coming back to it from the recent-apps list does not pass through this app, so no lock is
 * shown there. The dashboard's own sign-in is what protects the monitor; this is a privacy screen.
 */
final class AppLock {
    private static final String PREFS = "opsmonitor_lock";
    private static final String KEY_ENABLED = "enabled";
    private static final long GRACE_MS = 5 * 60 * 1000;

    /** SystemClock.elapsedRealtime() of the last unlock or launch; 0 = not unlocked in this process. */
    private static long sUnlockedAt;

    interface Callback {
        void onUnlocked();

        /** Cancelled, or failed for good. The message is null when the owner simply cancelled. */
        void onFailed(CharSequence message);
    }

    private AppLock() {}

    /**
     * Strong biometrics or the screen lock. Android 9 and 10 do not accept that pair, there the
     * class "weak or better" has to be asked for together with the screen lock.
     */
    static int authenticators() {
        if (Build.VERSION.SDK_INT == Build.VERSION_CODES.P || Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
            return Authenticators.BIOMETRIC_WEAK | Authenticators.DEVICE_CREDENTIAL;
        }
        return Authenticators.BIOMETRIC_STRONG | Authenticators.DEVICE_CREDENTIAL;
    }

    /** True when this phone has a fingerprint, face or screen lock that can be asked for. */
    static boolean isAvailable(Context context) {
        try {
            return BiometricManager.from(context).canAuthenticate(authenticators()) == BiometricManager.BIOMETRIC_SUCCESS;
        } catch (RuntimeException e) {
            return false;
        }
    }

    /** The owner's choice; until they make one it is "on". */
    static boolean isSwitchedOn(Context context) {
        return prefs(context).getBoolean(KEY_ENABLED, true);
    }

    static void setSwitchedOn(Context context, boolean on) {
        prefs(context).edit().putBoolean(KEY_ENABLED, on).apply();
    }

    /** Switched on and possible. A phone whose screen lock was removed has nothing to ask for, so it opens. */
    static boolean isEnabled(Context context) {
        return isSwitchedOn(context) && isAvailable(context);
    }

    static boolean needsUnlock(Context context) {
        if (!isEnabled(context)) return false;
        return sUnlockedAt == 0 || SystemClock.elapsedRealtime() - sUnlockedAt > GRACE_MS;
    }

    static void markUnlocked() {
        sUnlockedAt = SystemClock.elapsedRealtime();
    }

    /** Called when the monitor is opened: the five minutes count from the last time it was. */
    static void touch() {
        if (sUnlockedAt != 0) markUnlocked();
    }

    /** Forgets the last unlock, as a restart of the app does. */
    static void lockForTesting() {
        sUnlockedAt = 0;
    }

    static void prompt(FragmentActivity activity, final Callback callback) {
        BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle(activity.getString(R.string.lock_prompt_title))
                .setSubtitle(activity.getString(R.string.lock_prompt_subtitle))
                .setAllowedAuthenticators(authenticators())
                .setConfirmationRequired(false)
                .build();
        BiometricPrompt prompt = new BiometricPrompt(activity, ContextCompat.getMainExecutor(activity),
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                        markUnlocked();
                        callback.onUnlocked();
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, CharSequence message) {
                        boolean cancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED
                                || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                                || errorCode == BiometricPrompt.ERROR_CANCELED;
                        callback.onFailed(cancelled ? null : message);
                    }
                    // onAuthenticationFailed (finger not recognised): the system dialog stays open and says so.
                });
        try {
            prompt.authenticate(info);
        } catch (RuntimeException e) {
            callback.onFailed(e.getMessage());
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
