import CryptoKit
import Foundation

protocol GoogleTVPairingStore: Sendable {
    func load() -> GoogleTVPairingRecord?
    func save(_ record: GoogleTVPairingRecord) -> Bool
}

struct GoogleTVPairingRecord: Codable, Sendable {
    let certificate: Data
    let privateKey: Data
    let peerPin: Data
}

struct KeychainGoogleTVPairing: GoogleTVPairingStore {
    private static let account = "tv.google.pairing"

    func load() -> GoogleTVPairingRecord? {
        guard let text = Keychain.read(Self.account), let data = Data(base64Encoded: text) else { return nil }
        return try? JSONDecoder().decode(GoogleTVPairingRecord.self, from: data)
    }

    func save(_ record: GoogleTVPairingRecord) -> Bool {
        guard let data = try? JSONEncoder().encode(record) else { return false }
        return Keychain.write(Self.account, data.base64EncodedString())
    }

    static func forget() { Keychain.delete(account) }
}

enum GoogleTV {
    @MainActor private static var pairingRevision = 0

    @MainActor static func invalidate() { pairingRevision &+= 1 }

    static func answers(_ host: String) async -> Bool {
        guard TV.cleanHost(host) == host,
              let probe = try? await TCPTransport.open(host: host, port: 6467, timeout: .seconds(1)) else { return false }
        probe.close()
        return true
    }

    static func pair(_ tv: TVFound, store: any GoogleTVPairingStore = KeychainGoogleTVPairing(),
                     defaults: UserDefaults = .standard, code: @Sendable () async -> String?) async throws {
        guard TV.cleanHost(tv.host) == tv.host else { throw GoogleTVError.notPaired }
        let revision = await pairingRevision
        let identity = try store.load().map {
            try GoogleTVIdentity(certificate: $0.certificate, privateKey: $0.privateKey)
        } ?? GoogleTVIdentity.make()
        let wire = try await GoogleTVWire.open(host: tv.host, port: 6467, identity: identity, pin: nil)
        defer { wire.socket.close() }
        let clientCertificate = identity.certificate
        let peerCertificate = wire.peerCertificate
        try await GoogleTVPairingProtocol.run(wire, code: code) { entered in
            try GoogleTVIdentity.proof(code: entered, client: clientCertificate, server: peerCertificate)
        }
        guard let pin = GoogleTVWire.fingerprint(peerCertificate) else { throw GoogleTVError.protocolError }
        await TVLink.shared.disconnect()
        let record = GoogleTVPairingRecord(certificate: clientCertificate, privateKey: identity.privateKey, peerPin: pin)
        try await MainActor.run {
            try Task.checkCancellation()
            guard pairingRevision == revision else { throw GoogleTVError.setupChanged }
            guard store.save(record) else { throw GoogleTVError.identity }
            invalidate()
            defaults.set(tv.host, forKey: "tv.host")
            defaults.set(tv.name, forKey: "tv.name")
            defaults.set(TVFound.Brand.googleTV.rawValue, forKey: "tv.brand")
            if let service = tv.service { defaults.set(service, forKey: "tv.service") }
            else { defaults.removeObject(forKey: "tv.service") }
            defaults.removeObject(forKey: "tv.mac")
        }
    }

    @MainActor
    static func run(_ tool: String, _ args: [String: JSONValue], defaults: UserDefaults = .standard,
                    store: any GoogleTVPairingStore = KeychainGoogleTVPairing(),
                    runIsActive: @escaping @MainActor @Sendable () -> Bool,
                    confirm: (String, String) -> NodeResult?) async -> NodeResult {
        let settings = TVSettings(defaults)
        guard settings.enabled else { return .failed(GoogleTVError.disabled.localizedDescription) }
        guard runIsActive() else { return .failed("The run stopped.") }
        guard settings.brand == TVFound.Brand.googleTV.rawValue, let host = settings.host, TV.cleanHost(host) == host,
              let record = store.load() else { return .failed(GoogleTVError.notPaired.localizedDescription) }
        if tool == "tv_setup", let said = args["host"]?.string, !said.trimmingCharacters(in: .whitespaces).isEmpty,
           TV.cleanHost(said) != host { return .failed(GoogleTVError.notPaired.localizedDescription) }
        if tool == "tv_look" { return .failed("Google TV Remote doesn’t share the screen. Ask for status instead.") }
        let revision = pairingRevision
        let checkActive: @MainActor @Sendable () throws -> Void = {
            try Task.checkCancellation()
            guard runIsActive() else { throw CancellationError() }
            let current = TVSettings(defaults)
            guard current.enabled else { throw GoogleTVError.disabled }
            guard pairingRevision == revision, current.host == host, current.brand == settings.brand else {
                throw GoogleTVError.setupChanged
            }
        }
        do {
            let identity = try GoogleTVIdentity(certificate: record.certificate, privateKey: record.privateKey)
            let wire = try await GoogleTVWire.open(host: host, port: 6466, identity: identity, pin: record.peerPin)
            defer { wire.socket.close() }
            var remote = GoogleTVRemote(link: wire, checkActive: checkActive)
            try await remote.start()
            try checkActive()
            return try await command(tool, args, remote: &remote) { question, action in
                confirm(question, confirmationStep(host: host, pin: record.peerPin, action: action))
            }
        } catch is CancellationError {
            return .failed("The run stopped.")
        } catch let error as GoogleTVError {
            return .failed(error.localizedDescription)
        } catch ADBError.refused {
            return .failed(TVError.off(host).localizedDescription)
        } catch {
            return .failed(TVError(error, host: host).localizedDescription)
        }
    }

    enum ConfirmedAction {
        case key(Int)
        case submit(String)
    }

    static func confirmationStep(host: String, pin: Data, action: ConfirmedAction) -> String {
        let effect = switch action {
        case .key(let code): "key|\(code)"
        case .submit(let text): "submit|\(SHA256.hash(data: Data(text.utf8)))"
        }
        return "google_tv|\(host)|\(pin.base64EncodedString())|\(effect)"
    }

    @MainActor
    static func command(_ tool: String, _ args: [String: JSONValue], remote: inout GoogleTVRemote,
                        confirm: (String, ConfirmedAction) -> NodeResult?) async throws -> NodeResult {
        switch tool {
        case "tv_setup": return NodeResult(text: "Remy connected to your paired Google TV.")
        case "tv_status":
            guard remote.on == true else { return NodeResult(text: "The Google TV is in standby.") }
            if remote.features.contains(.ime) {
                _ = try await remote.waitForState(timeout: .milliseconds(400)) { $0.app != nil }
            }
            guard remote.on == true else { return NodeResult(text: "The Google TV is in standby.") }
            let app = remote.app.map { " It’s \(TV.place($0))." } ?? ""
            return NodeResult(text: "The Google TV is on." + app)
        case "tv_open":
            let name = args["app"]?.string ?? ""
            let app = TV.squash(name)
            if ["home", "homescreen", "thehomescreen"].contains(app) {
                return try await press(["home"], times: 1, long: false, remote: remote, confirm: confirm)
            }
            guard remote.features.contains(.appLink), let base = appLinks[app] else {
                return .failed("Google TV Remote can open Home, Netflix, YouTube, Prime Video, or Disney+ by name.")
            }
            let url = args["url"]?.string ?? ""
            let query = args["query"]?.string ?? ""
            var target = base
            if !url.isEmpty {
                guard let given = URLComponents(string: url), given.scheme?.lowercased() == "https",
                      given.user == nil, given.password == nil, given.port == nil,
                      let domain = given.host?.lowercased(), let expected = URL(string: base)?.host,
                      domain == expected || domain == expected.replacingOccurrences(of: "www.", with: "")
                else { return .failed("Give a link from \(name) to open it on the TV.") }
                target = url
            } else if !query.isEmpty {
                guard app == "youtube", var search = URLComponents(string: "https://www.youtube.com/results")
                else { return .failed("Open \(name) first, then search in the app with the remote.") }
                search.queryItems = [URLQueryItem(name: "search_query", value: query)]
                if let url = search.string { target = url }
            }
            try await remote.launch(target)
            return NodeResult(text: "Sent the \(name) link to the Google TV.")
        case "tv_key":
            let names = (args["keys"]?.array?.compactMap(\.string) ?? [args["key"]?.string].compactMap { $0 })
                .map { $0.lowercased().replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "-", with: "_") }
            return try await press(names, times: min(max(args["times"]?.integer ?? 1, 1), 20),
                                   long: args["long"]?.bool == true, remote: remote, confirm: confirm)
        case "tv_type":
            let text = args["text"]?.string ?? ""
            let submit = args["submit"]?.bool == true
            guard !text.isEmpty, text.utf16.count <= 200, !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { return .failed("Say up to 200 characters to type.") }
            guard remote.features.contains(.ime) else { return .failed("The Google TV didn’t offer remote typing.") }
            if submit && !remote.features.contains(.key) { return .failed("The Google TV didn’t offer remote buttons.") }
            guard try await remote.waitForState(until: { $0.canType }) else {
                return .failed("Put the cursor in a text field on the Google TV first.")
            }
            if submit, let ask = confirm("Google TV doesn’t show what Enter will choose. Type the text and press Enter?", .submit(text)) { return ask }
            guard try await remote.type(text) else { return .failed("Put the cursor in a text field on the Google TV first.") }
            if submit { try await remote.key(66) }
            return NodeResult(text: submit ? "Sent the text and Enter to the Google TV." : "Sent the text to the Google TV.")
        case "tv_volume":
            guard remote.features.contains(.volume), remote.features.contains(.key) else {
                return .failed("The Google TV didn’t offer remote volume control.")
            }
            let steps = min(max(args["steps"]?.integer ?? 3, 1), 30)
            switch args["action"]?.string {
            case "up", "down":
                for _ in 0..<steps { try await remote.key(args["action"]?.string == "up" ? 24 : 25) }
            case "mute", "unmute":
                guard try await remote.waitForState(until: { $0.volume != nil }), let muted = remote.volume?.muted else {
                    return .failed("The Google TV didn’t report whether it’s muted.")
                }
                if muted == (args["action"]?.string == "mute") { return NodeResult(text: "The volume is already \(muted ? "muted" : "unmuted").") }
                try await remote.key(164)
            case "set":
                return .failed("On Google TV, use volume up or down instead of setting a level.")
            default: return .failed("Volume takes up, down, mute or unmute.")
            }
            return NodeResult(text: "Sent the volume command to the TV.")
        case "tv_power":
            guard let action = args["action"]?.string, action == "on" || action == "off" else {
                return .failed("Power takes on or off.")
            }
            guard remote.features.contains(.power), remote.features.contains(.key) else {
                return .failed("The Google TV didn’t offer remote power control.")
            }
            if remote.on == (action == "on") { return NodeResult(text: "The Google TV is already \(action).") }
            try await remote.key(26)
            let deadline = ContinuousClock.now + .seconds(2)
            while ContinuousClock.now < deadline, remote.on != (action == "on") {
                do { try await remote.receive(until: deadline) } catch { break }
            }
            if remote.on == (action == "on") { return NodeResult(text: "The Google TV is \(action).") }
            return NodeResult(text: "Sent the power command. I couldn’t confirm the Google TV turned \(action).")
        default: return .failed("This Mac has no tool called \(tool).")
        }
    }

    private static let appLinks = [
        "netflix": "https://www.netflix.com/title",
        "youtube": "https://www.youtube.com",
        "primevideo": "https://www.primevideo.com",
        "amazonprimevideo": "https://www.primevideo.com",
        "disneyplus": "https://www.disneyplus.com",
    ]

    @MainActor
    private static func press(_ names: [String], times: Int, long: Bool, remote: GoogleTVRemote,
                              confirm: (String, ConfirmedAction) -> NodeResult?) async throws -> NodeResult {
        guard remote.features.contains(.key) else { return .failed("The Google TV didn’t offer remote buttons.") }
        let codes = names.compactMap { TV.keys[$0] }
        guard !codes.isEmpty, codes.count == names.count else { return .failed("Say which remote button to press.") }
        if names.contains(where: TV.presses.contains) {
            guard names.count == 1, times == 1, !long else {
                return .failed("Press Select on its own, once, so Remy can ask first.")
            }
            let button = codes[0] == 66 ? "Enter" : "Select"
            if let ask = confirm("Google TV doesn’t show me what \(button) will choose. Press it?", .key(codes[0])) { return ask }
        }
        guard !long else { return .failed("Google TV Remote only supports a short press from Remy.") }
        for code in codes {
            for _ in 0..<times { try await remote.key(code) }
        }
        return NodeResult(text: "Sent \(names.joined(separator: ", ")) to the TV.")
    }
}
