package io.beldex.opsmonitor;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.appcompat.widget.SwitchCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.fragment.app.FragmentActivity;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * First launch, and later "App settings" (the Change server shortcut): asks for the monitor's
 * address, checks that a monitor answers there, remembers it and opens it. Also holds the
 * app-lock switch.
 */
public class SetupActivity extends FragmentActivity {

    static final String ACTION_CHANGE_SERVER = "io.beldex.opsmonitor.action.CHANGE_SERVER";

    private final ExecutorService mExecutor = Executors.newSingleThreadExecutor();
    private final Handler mMain = new Handler(Looper.getMainLooper());

    private EditText mAddress;
    private Button mConnect;
    private View mStatusRow;
    private ProgressBar mProgress;
    private TextView mStatus;
    private SwitchCompat mLock;

    /** Counts checks, so the answer to an abandoned one is ignored. */
    private int mGeneration;
    private boolean mChecking;
    /** The unencrypted origin the owner has been warned about and may now confirm. */
    private String mWarnedOrigin;
    private final CompoundButton.OnCheckedChangeListener mLockListener = (button, on) -> onLockSwitched(on);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        final String current = ServerStore.get(this);

        // The settings of a locked app are behind the lock as well.
        if (current != null && AppLock.needsUnlock(this)) {
            startActivity(LockActivity.intent(this, LockActivity.THEN_SETTINGS, null));
            finish();
            return;
        }

        WindowCompat.enableEdgeToEdge(getWindow());
        // First launch: straight to typing. The resize mode set in the manifest is kept.
        getWindow().setSoftInputMode((getWindow().getAttributes().softInputMode
                & ~WindowManager.LayoutParams.SOFT_INPUT_MASK_STATE)
                | (current == null
                        ? WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE
                        : WindowManager.LayoutParams.SOFT_INPUT_STATE_HIDDEN));
        setContentView(R.layout.activity_setup);

        // Keep the content clear of the status bar, the navigation bar, cut-outs and the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.setup_root), (view, insets) -> {
            Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout()
                    | WindowInsetsCompat.Type.ime());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        mAddress = findViewById(R.id.setup_address);
        mConnect = findViewById(R.id.setup_connect);
        mStatusRow = findViewById(R.id.setup_status_row);
        mProgress = findViewById(R.id.setup_progress);
        mStatus = findViewById(R.id.setup_status);
        mLock = findViewById(R.id.setup_lock);
        ((TextView) findViewById(R.id.setup_version)).setText(getString(R.string.setup_version, BuildConfig.VERSION_NAME));
        ((TextView) findViewById(R.id.setup_subtitle)).setText(
                current == null ? R.string.setup_subtitle : R.string.settings_subtitle);

        if (savedInstanceState == null && current != null) {
            mAddress.setText(current);
            mAddress.setSelection(mAddress.length());
        }
        if (current != null) {
            Button keep = findViewById(R.id.setup_keep);
            keep.setText(getString(R.string.setup_keep_current, current.replaceFirst("^https://", "")));
            keep.setVisibility(View.VISIBLE);
            keep.setOnClickListener(v -> openMonitor());
        }

        mConnect.setOnClickListener(v -> submit());
        mAddress.setOnEditorActionListener((v, actionId, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                    && event.getAction() == KeyEvent.ACTION_DOWN;
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE || enter) {
                submit();
                return true;
            }
            return false;
        });
        mAddress.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}

            @Override public void afterTextChanged(Editable s) {
                // A new address needs a new check, and a new warning if it is unencrypted.
                if (mChecking) return;
                mWarnedOrigin = null;
                mConnect.setText(R.string.setup_connect);
                mStatusRow.setVisibility(View.GONE);
            }
        });
        if (current == null) mAddress.requestFocus();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (mLock != null) showLockState(); // a screen lock may have been added or removed in Android's settings
    }

    @Override
    protected void onDestroy() {
        mGeneration++;
        mExecutor.shutdownNow();
        super.onDestroy();
    }

    // ------------------------------------------------------------------ app lock

    private void showLockState() {
        boolean available = AppLock.isAvailable(this);
        setLockChecked(available && AppLock.isSwitchedOn(this));
        mLock.setEnabled(available);
        ((TextView) findViewById(R.id.setup_lock_hint)).setText(
                available ? R.string.lock_switch_hint : R.string.lock_switch_unavailable);
    }

    private void setLockChecked(boolean checked) {
        mLock.setOnCheckedChangeListener(null);
        mLock.setChecked(checked);
        mLock.setOnCheckedChangeListener(mLockListener);
    }

    private void onLockSwitched(boolean on) {
        if (!on) {
            AppLock.setSwitchedOn(this, false);
            return;
        }
        // Switching it on is confirmed once, so a lock that cannot be opened is never set.
        setLockChecked(false);
        AppLock.prompt(this, new AppLock.Callback() {
            @Override
            public void onUnlocked() {
                AppLock.setSwitchedOn(SetupActivity.this, true);
                setLockChecked(true);
            }

            @Override
            public void onFailed(CharSequence message) {
                AppLock.setSwitchedOn(SetupActivity.this, false);
            }
        });
    }

    // ------------------------------------------------------------------ server address

    private void submit() {
        if (mChecking) return;
        final ServerAddress address;
        try {
            address = ServerAddress.parse(mAddress.getText().toString());
        } catch (ServerAddress.InvalidAddressException e) {
            showMessage(getString(messageFor(e.problem)), R.color.danger);
            return;
        }
        if (!address.encrypted && !address.origin.equals(mWarnedOrigin)) {
            mWarnedOrigin = address.origin;
            mConnect.setText(R.string.setup_connect_unencrypted);
            showMessage(getString(R.string.warn_unencrypted, address.origin), R.color.warning);
            return;
        }

        hideKeyboard();
        setChecking(true, address.origin);
        final int generation = ++mGeneration;
        mExecutor.execute(() -> {
            final ServerCheck.Result result = ServerCheck.run(address.origin);
            mMain.post(() -> {
                if (generation != mGeneration || isFinishing() || isDestroyed()) return;
                setChecking(false, null);
                if (result.outcome == ServerCheck.Outcome.OK) {
                    ServerStore.set(this, address.origin);
                    openMonitor();
                } else {
                    showMessage(messageFor(address, result), R.color.danger);
                }
            });
        });
    }

    private void openMonitor() {
        // Whoever is on this screen has just set the app up or passed the lock.
        AppLock.markUnlocked();
        startActivity(LauncherActivity.openIntent(this, null)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        finish();
    }

    private void setChecking(boolean checking, String origin) {
        mChecking = checking;
        mConnect.setEnabled(!checking);
        mAddress.setEnabled(!checking);
        mProgress.setVisibility(checking ? View.VISIBLE : View.GONE);
        if (checking) {
            mStatus.setTextColor(getColor(R.color.text_muted));
            mStatus.setText(getString(R.string.setup_checking, origin));
            mStatusRow.setVisibility(View.VISIBLE);
        }
    }

    private void showMessage(String text, int colorRes) {
        mProgress.setVisibility(View.GONE);
        mStatus.setTextColor(getColor(colorRes));
        mStatus.setText(text);
        mStatusRow.setVisibility(View.VISIBLE);
    }

    private static int messageFor(ServerAddress.Problem problem) {
        switch (problem) {
            case EMPTY: return R.string.error_empty;
            case HTTPS_REQUIRED: return R.string.error_https_required;
            default: return R.string.error_not_an_address;
        }
    }

    private String messageFor(ServerAddress address, ServerCheck.Result result) {
        switch (result.outcome) {
            case UNKNOWN_HOST: return getString(R.string.error_unknown_host, address.host);
            case NO_ANSWER: return getString(R.string.error_no_answer, address.origin);
            case CERTIFICATE: return getString(R.string.error_certificate, address.host);
            case REDIRECT:
                return result.detail == null
                        ? getString(R.string.error_redirect_unknown)
                        : getString(R.string.error_redirect, result.detail);
            case NOT_A_MONITOR: return getString(R.string.error_not_a_monitor, address.origin, result.detail);
            default: return getString(R.string.error_generic, address.origin, result.detail);
        }
    }

    private void hideKeyboard() {
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) imm.hideSoftInputFromWindow(mAddress.getWindowToken(), 0);
    }
}
