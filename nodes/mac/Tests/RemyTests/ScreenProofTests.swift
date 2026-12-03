import CryptoKit
import Foundation
import Testing
@testable import Remy

struct ScreenProofTests {
    private let fingerprint = Array(repeating: "ab", count: 32).joined(separator: ":")

    @Test func proofBindsThePeerKeySessionAndFingerprint() throws {
        let key = P256.Signing.PrivateKey()
        let offer = sdp("sendonly")
        let transcript = try #require(ScreenProof.transcript(session: "test-one", sdp: offer, sending: true))
        #expect(transcript == Data("remy-screen-v1\ntest-one\n\(fingerprint.uppercased())".utf8))
        let proof = encode(try key.signature(for: transcript).rawRepresentation)
        let publicKey = encode(key.publicKey.x963Representation)
        #expect(ScreenProof.verifies(proof, transcript: transcript, key: publicKey))
        #expect(!ScreenProof.verifies(proof, transcript: transcript, key: encode(P256.Signing.PrivateKey().publicKey.x963Representation)))
        let different = try #require(ScreenProof.transcript(session: "test-two", sdp: offer, sending: true))
        #expect(!ScreenProof.verifies(proof, transcript: different, key: publicKey))
        let newFingerprint = offer.replacingOccurrences(of: fingerprint, with: Array(repeating: "cd", count: 32).joined(separator: ":"))
        let changed = try #require(ScreenProof.transcript(session: "test-one", sdp: newFingerprint, sending: true))
        #expect(!ScreenProof.verifies(proof, transcript: changed, key: publicKey))
    }

    @Test func rejectsExtraneousMediaOrBidirectionalVideo() {
        #expect(ScreenProof.transcript(session: "test", sdp: sdp("recvonly"), sending: false) != nil)
        #expect(ScreenProof.transcript(session: "test", sdp: sdp("recvonly"), sending: true) == nil)
        #expect(ScreenProof.transcript(session: "test", sdp: sdp("sendrecv"), sending: true) == nil)
        for media in ["m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "m=audio 9 UDP/TLS/RTP/SAVPF 111"] {
            #expect(ScreenProof.transcript(session: "test", sdp: sdp("sendonly") + media + "\r\n", sending: true) == nil)
        }
    }

    private func sdp(_ direction: String) -> String {
        "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=fingerprint:sha-256 \(fingerprint)\r\na=\(direction)\r\n"
    }

    private func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
