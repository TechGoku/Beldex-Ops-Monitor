package io.beldex.opsmonitor;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.fragment.app.FragmentActivity;

/** The lock screen: asks Android for fingerprint, face or screen lock, then goes where the owner was heading. */
public class LockActivity extends FragmentActivity {

    /** Where to go once unlocked: {@link #THEN_SETTINGS}, or (default) the monitor. */
    static final String EXTRA_THEN = "then";
    static final String THEN_SETTINGS = "settings";

    private TextView mMessage;
    private boolean mPrompting;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        WindowCompat.enableEdgeToEdge(getWindow());
        setContentView(R.layout.activity_lock);
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.lock_root), (view, insets) -> {
            Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        mMessage = findViewById(R.id.lock_message);
        findViewById(R.id.lock_unlock).setOnClickListener(v -> unlock());

        // Back leaves the app. It must never uncover a dashboard that is still open underneath:
        // the lock screen can be started on top of one, by a link for instance.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (isTaskRoot()) finish(); else moveTaskToBack(true);
            }
        });

        if (!AppLock.needsUnlock(this)) {
            proceed();
        } else if (savedInstanceState == null) {
            unlock(); // once, without waiting for a tap
        }
    }

    private void unlock() {
        if (mPrompting) return;
        mPrompting = true;
        mMessage.setVisibility(View.INVISIBLE);
        AppLock.prompt(this, new AppLock.Callback() {
            @Override
            public void onUnlocked() {
                mPrompting = false;
                proceed();
            }

            @Override
            public void onFailed(CharSequence message) {
                mPrompting = false;
                if (message != null && message.length() > 0) {
                    mMessage.setText(message);
                    mMessage.setVisibility(View.VISIBLE);
                }
            }
        });
    }

    private void proceed() {
        Intent next;
        if (THEN_SETTINGS.equals(getIntent().getStringExtra(EXTRA_THEN))) {
            next = new Intent(this, SetupActivity.class);
        } else {
            next = LauncherActivity.openIntent(this, getIntent().getData());
        }
        startActivity(next.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        finish();
    }

    static Intent intent(android.content.Context context, String then, Uri data) {
        Intent intent = new Intent(context, LockActivity.class).addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION);
        if (then != null) intent.putExtra(EXTRA_THEN, then);
        if (data != null) intent.setData(data);
        return intent;
    }
}
