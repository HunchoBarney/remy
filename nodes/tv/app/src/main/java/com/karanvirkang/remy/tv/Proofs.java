package com.karanvirkang.remy.tv;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class Proofs {
    interface Signer {
        byte[] signDer(byte[] message) throws GeneralSecurityException;
    }

    private static final Pattern FINGERPRINT = Pattern.compile(
            "a=fingerprint:sha-256 ((?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2})");
    private static final Pattern VIDEO = Pattern.compile("m=video [1-9][0-9]{0,4} UDP/TLS/RTP/SAVPF [0-9 ]+");
    private static final Pattern B64 = Pattern.compile("[A-Za-z0-9_-]+");
    private static final String ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    static boolean sessionId(String value) {
        return value != null && value.matches("[A-Za-z0-9_-]{1,64}");
    }

    static byte[] deviceTranscript(String purpose, String nonce, String installHash) {
        if (!("node".equals(purpose) || "redeem".equals(purpose))
                || decode(nonce, 32) == null
                || installHash == null || !installHash.matches("[0-9a-f]{64}")) {
            throw new IllegalArgumentException();
        }
        return utf8("remy-device-v1\n" + purpose + "\n" + nonce + "\n" + installHash);
    }

    static byte[] screenTranscript(String session, String fingerprint) {
        if (!sessionId(session) || fingerprint == null || !fingerprint.matches("(?:[0-9A-F]{2}:){31}[0-9A-F]{2}")) {
            throw new IllegalArgumentException();
        }
        return utf8("remy-screen-v1\n" + session + "\n" + fingerprint);
    }

    static String videoFingerprint(String sdp) {
        if (sdp == null || sdp.length() > 16_000 || sdp.indexOf('\0') >= 0) return null;
        String canonical = null;
        boolean video = false;
        for (String line : sdp.split("\\r?\\n", -1)) {
            if (line.indexOf('\r') >= 0) return null;
            String prefix = line.trim().toLowerCase(Locale.ROOT);
            if (prefix.startsWith("m=")) {
                if (video || !VIDEO.matcher(line).matches()) return null;
                video = true;
            }
            if (!prefix.startsWith("a=fingerprint")) continue;
            Matcher match = FINGERPRINT.matcher(line);
            if (!match.matches()) return null;
            String next = match.group(1).toUpperCase(Locale.ROOT);
            if (canonical != null && !canonical.equals(next)) return null;
            canonical = next;
        }
        return video ? canonical : null;
    }

    static String sign(Signer signer, byte[] transcript) throws GeneralSecurityException {
        return encode(derToRaw(signer.signDer(transcript)));
    }

    static boolean verifyScreen(String point, String proof, String session, String sdp) {
        String fingerprint = videoFingerprint(sdp);
        return fingerprint != null && sessionId(session) && verify(point, proof, screenTranscript(session, fingerprint));
    }

    static boolean verify(String point, String proof, byte[] transcript) {
        byte[] raw = decode(proof, 64);
        if (raw == null) return false;
        try {
            Signature verifier = Signature.getInstance("SHA256withECDSA");
            verifier.initVerify(publicKey(point));
            verifier.update(transcript);
            return verifier.verify(rawToDer(raw));
        } catch (GeneralSecurityException | IllegalArgumentException ignored) {
            return false;
        }
    }

    static ECPublicKey publicKey(String value) throws GeneralSecurityException {
        byte[] bytes = decode(value, 65);
        if (bytes == null || bytes[0] != 4) throw new GeneralSecurityException();
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(bytes, 1, 33));
        BigInteger y = new BigInteger(1, Arrays.copyOfRange(bytes, 33, 65));
        AlgorithmParameters parameters = AlgorithmParameters.getInstance("EC");
        parameters.init(new ECGenParameterSpec("secp256r1"));
        ECParameterSpec spec = parameters.getParameterSpec(ECParameterSpec.class);
        BigInteger p = ((ECFieldFp) spec.getCurve().getField()).getP();
        if (x.compareTo(p) >= 0 || y.compareTo(p) >= 0
                || !y.multiply(y).mod(p).equals(x.pow(3).add(spec.getCurve().getA().multiply(x))
                        .add(spec.getCurve().getB()).mod(p))) throw new GeneralSecurityException();
        return (ECPublicKey) KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(x, y), spec));
    }

    static String point(ECPublicKey key) {
        byte[] bytes = new byte[65];
        bytes[0] = 4;
        for (int i = 0; i < 2; ++i) {
            byte[] coordinate = (i == 0 ? key.getW().getAffineX() : key.getW().getAffineY()).toByteArray();
            int size = Math.min(coordinate.length, 32);
            System.arraycopy(coordinate, coordinate.length - size, bytes, 1 + i * 32 + 32 - size, size);
        }
        return encode(bytes);
    }

    static String deviceFingerprint(String point) {
        byte[] hash = sha256(utf8(point));
        StringBuilder result = new StringBuilder(19);
        for (int bit = 0; bit < 80; bit += 5) {
            if (bit > 0 && bit % 20 == 0) result.append('-');
            int index = bit / 8;
            int pair = (hash[index] & 255) << 8 | (hash[index + 1] & 255);
            result.append(ALPHABET.charAt((pair >>> (11 - bit % 8)) & 31));
        }
        return result.toString();
    }

    static String hashHex(String value) {
        byte[] hash = sha256(utf8(value));
        char[] chars = new char[hash.length * 2];
        for (int i = 0; i < hash.length; i++) {
            chars[i * 2] = HEX[(hash[i] & 255) >>> 4];
            chars[i * 2 + 1] = HEX[hash[i] & 15];
        }
        return new String(chars);
    }

    static byte[] utf8(String value) {
        return value.getBytes(StandardCharsets.UTF_8);
    }

    static String encode(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    static byte[] decode(String value, int size) {
        if (value == null || value.length() != (size * 8 + 5) / 6 || !B64.matcher(value).matches()) return null;
        try {
            byte[] bytes = Base64.getUrlDecoder().decode(value);
            return bytes.length == size && encode(bytes).equals(value) ? bytes : null;
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static byte[] sha256(byte[] bytes) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(bytes);
        } catch (GeneralSecurityException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static byte[] derToRaw(byte[] der) throws GeneralSecurityException {
        if (der.length < 8 || der.length > 72 || der[0] != 0x30 || der[1] != der.length - 2) {
            throw new GeneralSecurityException();
        }
        byte[] raw = new byte[64];
        int at = 2;
        for (int i = 0; i < 2; i++) {
            if (at + 2 > der.length || der[at++] != 2) throw new GeneralSecurityException();
            int len = der[at++] & 255;
            if (len < 1 || len > 33 || at + len > der.length || der[at] < 0
                    || (len > 1 && der[at] == 0 && der[at + 1] >= 0)
                    || (len == 33 && der[at] != 0)) throw new GeneralSecurityException();
            int count = Math.min(len, 32);
            System.arraycopy(der, at + len - count, raw, i * 32 + 32 - count, count);
            at += len;
        }
        if (at != der.length) throw new GeneralSecurityException();
        return raw;
    }

    private static byte[] rawToDer(byte[] raw) {
        byte[] r = new BigInteger(1, Arrays.copyOfRange(raw, 0, 32)).toByteArray();
        byte[] s = new BigInteger(1, Arrays.copyOfRange(raw, 32, 64)).toByteArray();
        byte[] der = new byte[6 + r.length + s.length];
        der[0] = 0x30;
        der[1] = (byte) (der.length - 2);
        der[2] = 2;
        der[3] = (byte) r.length;
        System.arraycopy(r, 0, der, 4, r.length);
        der[4 + r.length] = 2;
        der[5 + r.length] = (byte) s.length;
        System.arraycopy(s, 0, der, 6 + r.length, s.length);
        return der;
    }
}
