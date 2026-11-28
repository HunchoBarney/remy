import Foundation
import LiveKitWebRTC

@MainActor
final class ScreenPeer: NSObject {
    private static let factory: LKRTCPeerConnectionFactory = {
        LKRTCInitializeSSL()
        let encoder = LKRTCDefaultVideoEncoderFactory()
        if let h264 = encoder.supportedCodecs().first(where: { $0.name == "H264" }) { encoder.preferredCodec = h264 }
        return LKRTCPeerConnectionFactory(encoderFactory: encoder, decoderFactory: LKRTCDefaultVideoDecoderFactory())
    }()

    private let session: String
    private let key: String
    private let sending: Bool
    private let signal: ([String: Any]) -> Void
    private let failed: (String) -> Void
    private let received: (LKRTCVideoTrack) -> Void
    private let connected: () -> Void
    private var peer: LKRTCPeerConnection?
    private var localTrack: LKRTCVideoTrack?
    private var capture: ScreenCapture?
    private var localSDPSent = false
    private var remoteSDPStarted = false
    private var remoteSDPSet = false
    private var outgoing: [[String: Any]] = []
    private var incoming: [LKRTCIceCandidate] = []
    private let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)

    init?(session: String, key: String, sending: Bool, servers: [JSONValue],
          signal: @escaping ([String: Any]) -> Void, failed: @escaping (String) -> Void,
          received: @escaping (LKRTCVideoTrack) -> Void, connected: @escaping () -> Void) {
        self.session = session
        self.key = key
        self.sending = sending
        self.signal = signal
        self.failed = failed
        self.received = received
        self.connected = connected
        super.init()
        let config = LKRTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.iceServers = servers.prefix(8).compactMap { item in
            let urls = (item["urls"]?.array?.compactMap(\.string) ?? []).prefix(8).filter { url in
                url.utf8.count <= 256 && ["stun:", "stuns:", "turn:", "turns:"].contains(where: url.hasPrefix)
            }
            guard !urls.isEmpty else { return nil }
            return LKRTCIceServer(urlStrings: Array(urls), username: item["username"]?.string ?? "", credential: item["credential"]?.string ?? "")
        }
        guard let peer = Self.factory.peerConnection(with: config, constraints: constraints, delegate: self) else { return nil }
        self.peer = peer
        if sending {
            let source = Self.factory.videoSource(forScreenCast: true)
            let track = Self.factory.videoTrack(with: source, trackId: "screen")
            let settings = LKRTCRtpTransceiverInit()
            settings.direction = .sendOnly
            settings.streamIds = ["screen"]
            guard let transceiver = peer.addTransceiver(with: track, init: settings) else {
                peer.close()
                return nil
            }
            let parameters = transceiver.sender.parameters
            for encoding in parameters.encodings { encoding.maxBitrateBps = 4_000_000 }
            transceiver.sender.parameters = parameters
            localTrack = track
            capture = ScreenCapture(source: source) { [weak self] in
                Task { @MainActor in self?.fail("capture_ended") }
            }
        }
    }

    func offer() async {
        guard let peer, sending else { return }
        do {
            let sdp = try await peer.offer(for: constraints)
            try await publish(sdp, on: peer)
        } catch { fail("setup_failed") }
    }

    func receive(_ message: JSONValue) async {
        guard let peer, message["from"]?.string == (sending ? "viewer" : "source") else { return }
        if let sdp = message["sdp"] {
            guard !remoteSDPStarted, localSDPSent || !sending,
                  sdp["type"]?.string == (sending ? "answer" : "offer"),
                  let body = sdp["sdp"]?.string, let proof = message["proof"]?.string,
                  let transcript = ScreenProof.transcript(session: session, sdp: body, sending: !sending),
                  ScreenProof.verifies(proof, transcript: transcript, key: key) else { return fail("proof_invalid") }
            remoteSDPStarted = true
            do {
                try await peer.setRemoteDescription(LKRTCSessionDescription(type: sending ? .answer : .offer, sdp: body))
                guard self.peer === peer else { return }
                remoteSDPSet = true
                let queued = incoming
                incoming.removeAll()
                for candidate in queued { try await peer.add(candidate) }
                guard self.peer === peer else { return }
                if sending {
                    try await capture?.start()
                } else {
                    let answer = try await peer.answer(for: constraints)
                    try await publish(answer, on: peer)
                }
            } catch { fail("setup_failed") }
            return
        }
        guard let candidate = message["candidate"], let line = candidate["candidate"]?.string, line.utf8.count <= 1_000,
              let index = candidate["sdpMLineIndex"]?.integer ?? (candidate["sdpMid"]?.string != nil ? 0 : nil),
              index == 0 else { return }
        let ice = LKRTCIceCandidate(sdp: line, sdpMLineIndex: Int32(index), sdpMid: candidate["sdpMid"]?.string)
        if remoteSDPSet {
            try? await peer.add(ice)
        } else if incoming.count < 128 {
            incoming.append(ice)
        }
    }

    func close() {
        let peer = self.peer
        self.peer = nil
        capture?.stop()
        capture = nil
        localTrack?.isEnabled = false
        localTrack = nil
        peer?.close()
        incoming.removeAll()
        outgoing.removeAll()
    }

    private func publish(_ description: LKRTCSessionDescription, on peer: LKRTCPeerConnection) async throws {
        guard self.peer === peer, let transcript = ScreenProof.transcript(session: session, sdp: description.sdp, sending: sending) else {
            throw CancellationError()
        }
        let proof = try DeviceKey.screenProof(transcript)
        try await peer.setLocalDescription(description)
        guard self.peer === peer else { return }
        signal(["sdp": ["type": sending ? "offer" : "answer", "sdp": description.sdp], "proof": proof])
        localSDPSent = true
        for candidate in outgoing { signal(["candidate": candidate]) }
        outgoing.removeAll()
    }

    private func fail(_ reason: String) {
        guard peer != nil else { return }
        failed(reason)
    }
}

extension ScreenPeer: LKRTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didGenerate candidate: LKRTCIceCandidate) {
        let line = candidate.sdp, index = candidate.sdpMLineIndex, mid = candidate.sdpMid
        Task { @MainActor [weak self] in
            guard let self, self.peer === peer else { return }
            var value: [String: Any] = ["candidate": line, "sdpMLineIndex": index]
            if let mid { value["sdpMid"] = mid }
            if localSDPSent {
                signal(["candidate": value])
            } else if outgoing.count < 128 {
                outgoing.append(value)
            }
        }
    }

    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didAdd receiver: LKRTCRtpReceiver, streams: [LKRTCMediaStream]) {
        guard let track = receiver.track as? LKRTCVideoTrack else { return }
        Task { @MainActor [weak self] in
            guard let self, self.peer === peer, !sending, remoteSDPStarted else { return }
            received(track)
        }
    }

    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCPeerConnectionState) {
        guard state == .connected || state == .failed || state == .closed || state == .disconnected else { return }
        Task { @MainActor [weak self] in
            guard let self, self.peer === peer else { return }
            if state == .connected {
                connected()
            } else {
                fail("connection_ended")
            }
        }
    }

    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didOpen channel: LKRTCDataChannel) { channel.close() }
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCSignalingState) {}
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didAdd stream: LKRTCMediaStream) {}
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didRemove stream: LKRTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peer: LKRTCPeerConnection) {}
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCIceConnectionState) {}
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didChange state: LKRTCIceGatheringState) {}
    nonisolated func peerConnection(_ peer: LKRTCPeerConnection, didRemove candidates: [LKRTCIceCandidate]) {}
}
