package com.karanvirkang.remy.tv;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

import org.json.JSONException;
import org.json.JSONObject;

final class DeviceVault {
    private static final String TOKEN_ENTRY = "encrypted_token";
    private final String deviceAlias;
    private final String tokenAlias;
    private final SharedPreferences prefs;
    private final String scope;
    private final boolean hardwareRequired;

    DeviceVault(Context context, String origin) {
        this(context, origin, "receiver", true);
    }

    DeviceVault(Context context, String origin, String profile, boolean hardwareRequired) {
        prefs = context.getSharedPreferences(profile, Context.MODE_PRIVATE);
        deviceAlias = profile + ".identity.p256";
        tokenAlias = profile + ".vault.aes";
        scope = context.getPackageName() + "\n" + origin + "\n" + profile;
        this.hardwareRequired = hardwareRequired;
    }

    NodeApi.Identity load() throws IOException, GeneralSecurityException {
        String sealed = prefs.getString(TOKEN_ENTRY, null);
        if (sealed == null) return null;
        KeyStore store = keyStore();
        return identity(store, decrypt(store, sealed));
    }

    interface Minter {
        String mint(String device) throws IOException, JSONException;
    }

    NodeApi.Identity provision(Minter minter) throws IOException, JSONException, GeneralSecurityException {
        NodeApi.Identity existing = load();
        if (existing != null) return existing;
        KeyStore store = keyStore();
        createDeviceKey(store);
        deviceEntry(store);
        SecretKey aes = aes(store, true);
        String device = prefs.getString("install_device", null);
        if (device == null) {
            byte[] bytes = new byte[16];
            new SecureRandom().nextBytes(bytes);
            StringBuilder id = new StringBuilder(32);
            for (byte value : bytes) id.append(Character.forDigit((value & 255) >>> 4, 16))
                    .append(Character.forDigit(value & 15, 16));
            device = id.toString();
            commit(prefs.edit().putString("install_device", device));
        }
        String token = minter.mint(device);
        if (!NodeApi.isToken(token)) throw new IOException("install refused");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, aes);
        cipher.updateAAD(Proofs.utf8(scope));
        byte[] encrypted = cipher.doFinal(Proofs.utf8(token));
        commit(prefs.edit().putString(TOKEN_ENTRY, Proofs.encode(cipher.getIV()) + "." + Proofs.encode(encrypted)));
        return identity(store, token);
    }

    boolean linked(NodeApi.Identity identity) {
        return identity != null && binding(identity).equals(prefs.getString("linked", ""));
    }

    void markLinked(NodeApi.Identity identity) throws IOException {
        commit(prefs.edit().putString("linked", binding(identity)).remove("needs_relink"));
    }

    boolean needsRelink() { return prefs.getBoolean("needs_relink", false); }

    void requireRelink() { prefs.edit().putBoolean("needs_relink", true).apply(); }

    void reset() throws IOException, GeneralSecurityException {
        KeyStore store = keyStore();
        store.deleteEntry(deviceAlias);
        store.deleteEntry(tokenAlias);
        commit(prefs.edit().remove(TOKEN_ENTRY).remove("linked").remove("mac_pin").remove("needs_relink"));
    }

    ScreenSession.Mac pin(NodeApi.Identity identity) {
        if (!linked(identity)) return null;
        try {
            JSONObject pin = new JSONObject(prefs.getString("mac_pin", "{}"));
            if (!binding(identity).equals(NodeApi.string(pin, "binding"))) return null;
            return ScreenSession.Mac.parse(NodeApi.string(pin, "id"), "mac",
                    NodeApi.string(pin, "name"), NodeApi.string(pin, "key"));
        } catch (JSONException ex) {
            return null;
        }
    }

    void savePin(NodeApi.Identity identity, ScreenSession.Mac pin) throws IOException, JSONException {
        if (!linked(identity)) throw new IOException("install is not linked");
        JSONObject data = NodeApi.json("binding", binding(identity), "id", pin.id(),
                "name", pin.name(), "key", pin.key());
        commit(prefs.edit().putString("mac_pin", data.toString()));
    }

    private String binding(NodeApi.Identity identity) {
        return Proofs.hashHex(scope + "\n" + identity.install + "\n" + identity.point);
    }

    private String decrypt(KeyStore store, String sealed) throws GeneralSecurityException {
        String[] parts = sealed.split("\\.", -1);
        if (parts.length != 2) throw new GeneralSecurityException("encrypted token invalid");
        byte[] iv = Proofs.decode(parts[0], 12);
        byte[] ciphertext = Proofs.decode(parts[1], 63);
        if (iv == null || ciphertext == null) throw new GeneralSecurityException("encrypted token invalid");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, aes(store, false), new GCMParameterSpec(128, iv));
        cipher.updateAAD(Proofs.utf8(scope));
        String token = new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8);
        if (!NodeApi.isToken(token)) throw new GeneralSecurityException("encrypted token invalid");
        return token;
    }

    private static KeyStore keyStore() throws IOException, GeneralSecurityException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    private void createDeviceKey(KeyStore store) throws GeneralSecurityException {
        if (store.containsAlias(deviceAlias)) return;
        KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
        generator.initialize(new KeyGenParameterSpec.Builder(deviceAlias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build());
        generator.generateKeyPair();
    }

    private NodeApi.Identity identity(KeyStore store, String token) throws GeneralSecurityException {
        KeyStore.PrivateKeyEntry entry = deviceEntry(store);
        ECPublicKey point = (ECPublicKey) entry.getCertificate().getPublicKey();
        return new NodeApi.Identity(token, Proofs.point(point), transcript -> {
            Signature signature = Signature.getInstance("SHA256withECDSA");
            signature.initSign(entry.getPrivateKey());
            signature.update(transcript);
            return signature.sign();
        });
    }

    private KeyStore.PrivateKeyEntry deviceEntry(KeyStore store) throws GeneralSecurityException {
        if (!(store.getEntry(deviceAlias, null) instanceof KeyStore.PrivateKeyEntry entry)
                || !(entry.getCertificate().getPublicKey() instanceof ECPublicKey)) {
            throw new GeneralSecurityException("device key unavailable");
        }
        if (hardwareRequired && !KeyFactory.getInstance("EC", "AndroidKeyStore")
                .getKeySpec(entry.getPrivateKey(), KeyInfo.class).isInsideSecureHardware()) {
            throw new UnsupportedDeviceKey();
        }
        return entry;
    }

    static final class UnsupportedDeviceKey extends GeneralSecurityException { }

    private SecretKey aes(KeyStore store, boolean create) throws GeneralSecurityException {
        if (store.getKey(tokenAlias, null) instanceof SecretKey key) return key;
        if (!create) throw new GeneralSecurityException("token key unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(tokenAlias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return generator.generateKey();
    }

    private static void commit(SharedPreferences.Editor editor) throws IOException {
        if (!editor.commit()) throw new IOException("local receiver storage is unavailable");
    }
}
