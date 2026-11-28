package com.karanvirkang.remy.tv;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

final class PeerDiscovery {
    private String request;
    private List<ScreenSession.Mac> candidates = Collections.emptyList();

    void begin(String id) {
        request = id;
        candidates = Collections.emptyList();
    }

    boolean receive(String id, JSONArray devices) {
        if (request == null || !request.equals(id) || devices == null) return false;
        request = null;
        Map<String, ScreenSession.Mac> found = new LinkedHashMap<>();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < devices.length(); i++) {
            JSONObject device = devices.optJSONObject(i);
            if (device == null) continue;
            String deviceId = NodeApi.string(device, "id");
            if (deviceId == null) continue;
            if (!seen.add(deviceId)) {
                found.remove(deviceId);
                continue;
            }
            ScreenSession.Mac mac = ScreenSession.Mac.parse(deviceId, NodeApi.string(device, "kind"),
                    NodeApi.string(device, "name"), NodeApi.string(device, "key"));
            if (mac != null) found.put(mac.id(), mac);
        }
        candidates = Collections.unmodifiableList(new ArrayList<>(found.values()));
        return true;
    }

    List<ScreenSession.Mac> candidates() { return candidates; }

    boolean isCurrent(ScreenSession.Mac mac) {
        for (ScreenSession.Mac candidate : candidates) if (candidate == mac) return true;
        return false;
    }
}
