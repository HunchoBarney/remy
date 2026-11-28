package com.karanvirkang.remy.tv;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

public final class ScreenIntentActivity extends Activity {
    static final String LAUNCH = "com.karanvirkang.remy.tv.SCREEN";
    static final String HINT = "com.karanvirkang.remy.tv.SCREEN_HINT";
    static final String SESSION_EXTRA = "remy_session";
    static final String ACTION_EXTRA = "remy_action";

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        try {
            Intent incoming = getIntent();
            if (incoming.getData() != null || incoming.getSelector() != null) return;
            Intent receiver = new Intent(this, ReceiverActivity.class);
            String id = null;
            if (LAUNCH.equals(incoming.getAction())) {
                if (incoming.getExtras() == null || incoming.getExtras().size() != 1) return;
                id = incoming.getStringExtra(SESSION_EXTRA);
                if (!Proofs.sessionId(id)) return;
                receiver.putExtra(SESSION_EXTRA, id);
            } else if (!Intent.ACTION_MAIN.equals(incoming.getAction())) {
                return;
            }
            if (!ReceiverActivity.routeWithoutForeground(id)) startActivity(receiver);
        } catch (RuntimeException ignored) {
        } finally {
            finish();
        }
    }
}
