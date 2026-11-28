package com.karanvirkang.remy.tv;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.UUID;

import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class DeviceVaultTest {
    @Test public void deviceKeySurvivesLoadsAndTheTokenIsSealedToTheProfile() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String profile = "fixture." + UUID.randomUUID();
        String origin = "https://fixture.invalid";
        DeviceVault vault = new DeviceVault(context, origin, profile, false);
        SharedPreferences prefs = context.getSharedPreferences(profile, Context.MODE_PRIVATE);
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        try {
            byte[] fixture = new byte[32];
            new SecureRandom().nextBytes(fixture);
            String token = "jv1_" + Proofs.encode(fixture);
            assertNull(vault.load());
            NodeApi.Identity first = vault.provision(id -> {
                assertTrue(id.matches("[0-9a-f]{32}"));
                return token;
            });
            assertEquals(Proofs.hashHex(token), first.install);
            assertNull(store.getKey(profile + ".identity.p256", null).getEncoded());
            assertNull(store.getKey(profile + ".vault.aes", null).getEncoded());
            assertFalse(prefs.getAll().toString().contains(token));
            assertFalse(vault.linked(first));
            vault.markLinked(first);

            DeviceVault reopened = new DeviceVault(context, origin, profile, false);
            NodeApi.Identity loaded = reopened.load();
            assertEquals(first.point, loaded.point);
            assertEquals(first.install, loaded.install);
            assertTrue(reopened.linked(loaded));
            byte[] proof = Proofs.utf8("Android Keystore fixture");
            assertTrue(Proofs.verify(loaded.point, Proofs.sign(loaded.signer, proof), proof));
            assertThrows(GeneralSecurityException.class,
                    () -> new DeviceVault(context, "https://other.invalid", profile, false).load());
            reopened.requireRelink();
            assertTrue(reopened.needsRelink());
            reopened.reset();
            assertFalse(reopened.needsRelink());
            assertFalse(reopened.linked(loaded));
            assertNull(reopened.load());
        } finally {
            store.deleteEntry(profile + ".identity.p256");
            store.deleteEntry(profile + ".vault.aes");
            context.deleteSharedPreferences(profile);
        }
    }
}
