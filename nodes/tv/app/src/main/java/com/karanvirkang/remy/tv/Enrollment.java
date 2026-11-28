package com.karanvirkang.remy.tv;

import java.util.Locale;

final class Enrollment {
    enum Result { WAITING, REGISTERED, REJECTED }

    private long deadline;

    static String linkCode(String entered) {
        String code = entered.toUpperCase(Locale.ROOT).replaceAll("[ -]", "");
        return code.matches("[23456789ABCDEFGHJKMNPQRSTVWXYZ]{6}") ? code : null;
    }

    Result redeem(int status, boolean deviceKeyRegistered, boolean accountPresent, boolean waiting,
                  long expires, String shownFingerprint, String ownFingerprint, long now) {
        if (deadline > 0 && now >= deadline) return Result.REJECTED;
        if (status == 200 && deviceKeyRegistered && accountPresent) return Result.REGISTERED;
        if (status != 202 || !waiting || !ownFingerprint.equals(shownFingerprint)
                || expires <= now || expires - now > 600_000) return Result.REJECTED;
        deadline = deadline == 0 ? expires : Math.min(deadline, expires);
        return Result.WAITING;
    }

    static final class SocketReady {
        private boolean ready;
        private boolean keyed;

        boolean update(String type, boolean canLinkDevices) {
            if (ready && keyed) return false;
            if ("ready".equals(type)) ready = true;
            if ("features".equals(type)) keyed = canLinkDevices;
            return ready && keyed;
        }
    }
}
