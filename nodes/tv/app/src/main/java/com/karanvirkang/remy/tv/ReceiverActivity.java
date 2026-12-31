package com.karanvirkang.remy.tv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.PictureInPictureParams;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.hardware.input.InputManager;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.Rational;
import android.view.Gravity;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.VerifiedKeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.List;

import org.webrtc.SurfaceViewRenderer;

public final class ReceiverActivity extends Activity {
    private static ReceiverActivity current;
    private ReceiverController controller;
    private SurfaceViewRenderer surface;
    private ScrollView statusPanel;
    private TextView status;
    private TextView identity;
    private TextView compare;
    private EditText code;
    private Button enroll;
    private Button discover;
    private Button confirm;
    private Button reset;
    private LinearLayout options;
    private ScreenSession.Mac selected;
    private VerifiedKeyEvent physicalDown;
    private boolean started;
    private boolean resumed;
    private boolean playing;
    private boolean hideStatusForPip;

    private final BroadcastReceiver hints = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent event) {
            if (!ScreenIntentActivity.HINT.equals(event.getAction()) || !getPackageName().equals(event.getPackage())
                    || event.getData() != null) return;
            try {
                String id = event.getStringExtra(ScreenIntentActivity.SESSION_EXTRA);
                String action = event.getStringExtra(ScreenIntentActivity.ACTION_EXTRA);
                if (Proofs.sessionId(id) && ("small".equals(action) || "full".equals(action) || "close".equals(action))) {
                    controller.hint(id, action);
                }
            } catch (RuntimeException ignored) { }
        }
    };

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        FrameLayout root = new FrameLayout(this);
        surface = new SurfaceViewRenderer(this);
        surface.setSecure(true);
        surface.setVisibility(View.GONE);
        root.addView(surface, new FrameLayout.LayoutParams(-1, -1));

        statusPanel = new ScrollView(this);
        statusPanel.setFillViewport(true);
        LinearLayout controls = new LinearLayout(this);
        controls.setPadding(dp(48), dp(32), dp(48), dp(32));
        controls.setOrientation(LinearLayout.VERTICAL);
        controls.setGravity(Gravity.CENTER_VERTICAL);
        status = new TextView(this);
        status.setTextSize(24);
        controls.addView(status);
        identity = new TextView(this);
        identity.setTextSize(20);
        controls.addView(identity);

        code = new EditText(this);
        code.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        code.setSingleLine(true);
        code.setSaveEnabled(false);
        code.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        code.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        code.setHint("Device link code");
        controls.addView(code);
        enroll = button("Link TV");
        enroll.setOnClickListener(v -> {
            String entered = code.getText().toString();
            code.getText().clear();
            controller.enroll(entered);
        });
        controls.addView(enroll);
        discover = button("Find a Mac");
        discover.setOnClickListener(v -> controller.findMac());
        controls.addView(discover);
        reset = button("Reset local link");
        reset.setVisibility(View.GONE);
        reset.setOnClickListener(v -> new AlertDialog.Builder(this)
                .setTitle("Reset this TV’s Remy link?")
                .setMessage("This clears the TV’s local key and Mac pin. Use a new link code from your Mac to set it up again.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Reset link", (dialog, button) -> controller.resetLink())
                .show());
        controls.addView(reset);
        options = new LinearLayout(this);
        options.setOrientation(LinearLayout.VERTICAL);
        controls.addView(options);
        compare = new TextView(this);
        compare.setTextSize(20);
        controls.addView(compare);
        confirm = button("Confirm with the remote");
        controls.addView(confirm);

        statusPanel.addView(controls);
        root.addView(statusPanel, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        config(false, false, null, null);
        candidates(java.util.Collections.emptyList());
        controller = new ReceiverController(this);
        current = this;
    }

    static boolean routeWithoutForeground(String id) {
        ReceiverActivity viewer = current;
        if (viewer == null) return false;
        if (viewer.isInPictureInPictureMode() || viewer.controller.hasScreenRequest()) return true;
        if (!viewer.resumed) return false;
        if (id != null) viewer.controller.launch(id);
        return true;
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        registerHints();
        controller.start(getIntent().getStringExtra(ScreenIntentActivity.SESSION_EXTRA));
        getIntent().removeExtra(ScreenIntentActivity.SESSION_EXTRA);
    }

    @SuppressLint("UnspecifiedRegisterReceiverFlag")
    private void registerHints() {
        IntentFilter filter = new IntentFilter(ScreenIntentActivity.HINT);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(hints, filter, Context.RECEIVER_EXPORTED);
        else registerReceiver(hints, filter);
    }

    @Override protected void onNewIntent(Intent incoming) {
        super.onNewIntent(incoming);
        setIntent(incoming);
        String id = incoming.getStringExtra(ScreenIntentActivity.SESSION_EXTRA);
        if (started && Proofs.sessionId(id)) {
            incoming.removeExtra(ScreenIntentActivity.SESSION_EXTRA);
            controller.launch(id);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        controller.presentationChanged();
    }

    @Override protected void onPause() {
        resumed = false;
        physicalDown = null;
        super.onPause();
    }

    @Override protected void onStop() {
        started = false;
        unregisterReceiver(hints);
        controller.stop();
        code.getText().clear();
        super.onStop();
    }

    @Override protected void onDestroy() {
        if (current == this) current = null;
        controller.destroy();
        super.onDestroy();
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused) physicalDown = null;
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (selected == null || !confirm.isShown() || !confirm.hasFocus() || !hasWindowFocus()
                || (event.getKeyCode() != KeyEvent.KEYCODE_DPAD_CENTER && event.getKeyCode() != KeyEvent.KEYCODE_ENTER)) {
            return super.dispatchKeyEvent(event);
        }
        VerifiedKeyEvent key = verifiedRemote(event);
        if (key == null) {
            physicalDown = null;
            return true;
        }
        if (key.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) physicalDown = key;
        if (key.getAction() == KeyEvent.ACTION_UP) {
            VerifiedKeyEvent down = physicalDown;
            physicalDown = null;
            if (down != null && down.getDeviceId() == key.getDeviceId() && down.getKeyCode() == key.getKeyCode()
                    && down.getDownTimeNanos() == key.getDownTimeNanos()
                    && !Boolean.TRUE.equals(key.getFlag(KeyEvent.FLAG_CANCELED))) {
                controller.confirmMac(selected);
            }
        }
        return true;
    }

    private VerifiedKeyEvent verifiedRemote(KeyEvent event) {
        InputManager manager = getSystemService(InputManager.class);
        if (manager == null || !(manager.verifyInputEvent(event) instanceof VerifiedKeyEvent key)
                || key.getKeyCode() != event.getKeyCode() || key.getDeviceId() < 0) return null;
        InputDevice device = manager.getInputDevice(key.getDeviceId());
        return device != null && !device.isVirtual() && device.supportsSource(InputDevice.SOURCE_DPAD) ? key : null;
    }

    void config(boolean linked, boolean canEdit, String pin, String fingerprint) {
        reset.setVisibility(View.GONE);
        int inputVisible = !linked && canEdit ? View.VISIBLE : View.GONE;
        code.setVisibility(inputVisible);
        enroll.setVisibility(inputVisible);
        discover.setVisibility(linked && canEdit ? View.VISIBLE : View.GONE);
        String shown = fingerprint == null ? "" : "TV fingerprint: " + fingerprint;
        if (pin != null) shown += "\nPinned Mac: " + pin;
        identity.setText(shown);
        identity.setVisibility(shown.isEmpty() ? View.GONE : View.VISIBLE);
    }

    void showReset() { reset.setVisibility(View.VISIBLE); }

    void candidates(List<ScreenSession.Mac> choices) {
        selected = null;
        physicalDown = null;
        compare.setVisibility(View.GONE);
        confirm.setVisibility(View.GONE);
        options.removeAllViews();
        for (ScreenSession.Mac mac : choices) {
            Button choose = button(mac.name() + " · " + Proofs.deviceFingerprint(mac.key()));
            choose.setOnClickListener(v -> {
                selected = mac;
                physicalDown = null;
                compare.setText(getString(R.string.compare_mac, Proofs.deviceFingerprint(mac.key())));
                compare.setVisibility(View.VISIBLE);
                confirm.setVisibility(View.VISIBLE);
                confirm.requestFocus();
            });
            options.addView(choose);
        }
    }

    void status(String message) {
        status.setText(message);
        refreshStatus();
    }

    private void refreshStatus() {
        statusPanel.setVisibility(hideStatusForPip || (playing && status.length() == 0) ? View.GONE : View.VISIBLE);
    }

    SurfaceViewRenderer renderer() { return surface; }

    void showVideo(boolean show) {
        playing = show;
        if (show) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        surface.setVisibility(show ? View.VISIBLE : View.GONE);
        refreshStatus();
    }

    String appliedLayout() {
        if (isInPictureInPictureMode()) return "small";
        return resumed ? "full" : null;
    }

    void applyLayout(LayoutHints layout) {
        boolean inPip = isInPictureInPictureMode();
        if (layout.wantsSmall()) {
            if (!layout.trySmall(resumed, inPip)) return;
            boolean accepted = false;
            if (getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
                try {
                    accepted = enterPictureInPictureMode(
                            new PictureInPictureParams.Builder().setAspectRatio(new Rational(16, 9)).build());
                } catch (IllegalStateException | IllegalArgumentException ignored) { }
            }
            layout.smallRequestResult(accepted);
            if (!accepted) Toast.makeText(this, R.string.pip_unavailable, Toast.LENGTH_SHORT).show();
        } else if (layout.takeFullTransition(inPip)) {
            try {
                startActivity(new Intent(this, ReceiverActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP));
            } catch (IllegalStateException | SecurityException ignored) {
                layout.fullRequestFailed();
            }
        }
    }

    @Override public void onPictureInPictureModeChanged(boolean pip, Configuration configuration) {
        super.onPictureInPictureModeChanged(pip, configuration);
        hideStatusForPip = pip;
        refreshStatus();
        controller.pictureModeChanged();
    }

    private Button button(String text) {
        Button button = new Button(this);
        button.setText(text);
        button.setFocusable(true);
        return button;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
