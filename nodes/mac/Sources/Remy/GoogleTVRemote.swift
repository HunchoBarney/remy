import Foundation

struct GoogleTVRemote: Sendable {
    typealias Message = GoogleTVMessage

    struct Features: OptionSet {
        let rawValue: UInt64
        static let ping = Self(rawValue: 1 << 0)
        static let key = Self(rawValue: 1 << 1)
        static let ime = Self(rawValue: 1 << 2)
        static let power = Self(rawValue: 1 << 5)
        static let volume = Self(rawValue: 1 << 6)
        static let appLink = Self(rawValue: 1 << 9)
    }

    struct Volume: Equatable {
        let level: Int
        let max: Int
        let muted: Bool
    }

    private let link: any GoogleTVFramedLink
    private let checkActive: @MainActor @Sendable () throws -> Void
    private(set) var features: Features = []
    private(set) var on: Bool?
    private(set) var app: String?
    private(set) var volume: Volume?
    private var imeCounter: UInt64?
    private var fieldCounter: UInt64?
    private var hasAppCounter = false
    private var hasFieldCounter = false

    var canType: Bool { features.contains(.ime) && imeCounter != nil && fieldCounter != nil }

    init(link: any GoogleTVFramedLink, checkActive: @escaping @MainActor @Sendable () throws -> Void = {}) {
        self.link = link
        self.checkActive = checkActive
    }

    mutating func start() async throws {
        let until = ContinuousClock.now + .seconds(5)
        while on == nil {
            try await receive(until: until)
        }
    }

    mutating func waitForState(timeout: Duration = .seconds(1), until ready: (Self) -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now + timeout
        while !ready(self) {
            do { try await receive(until: deadline) }
            catch ADBError.timedOut { return false }
        }
        return true
    }

    mutating func receive(until deadline: ContinuousClock.Instant) async throws {
        try Task.checkCancellation()
        guard ContinuousClock.now < deadline else { throw ADBError.timedOut }
        let message = try await link.receive(until: deadline)
        if let cfg = try message.message(1) {
            let requested: Features = [.ping, .key, .ime, .power, .volume, .appLink]
            features = requested.intersection(Features(rawValue: cfg.integer(1) ?? 0))
            let device = Message.integer(3, 1) + Message.string(4, "1")
                + Message.string(5, "atvremote") + Message.string(6, "1.0.0")
            try await send(1, Message.integer(1, features.rawValue) + Message.bytes(2, device))
        }
        if message.bytes(2) != nil { try await send(2, Message.integer(1, features.rawValue)) }
        if message.bytes(3) != nil { throw GoogleTVError.protocolError }
        if let ping = try message.message(8) { try await send(9, Message.integer(1, ping.integer(1) ?? 0)) }
        if let start = try message.message(40) { on = start.integer(1) == 1 }
        if let volume = try message.message(50), let max = volume.integer(6).flatMap(Int.init(exactly:)),
           let level = Int(exactly: volume.integer(7) ?? 0), (0...1000).contains(max), level <= max {
            self.volume = Volume(level: level, max: max, muted: volume.integer(8) == 1)
        }
        if let injection = try message.message(20) {
            let appInfo = try injection.message(1)
            app = appInfo?.string(12).flatMap { $0.isEmpty ? nil : $0 }
            imeCounter = appInfo.map { $0.integer(1) ?? 0 }
            fieldCounter = try injection.message(2).map { $0.integer(1) ?? 0 }
            hasAppCounter = (imeCounter ?? 0) != 0
            hasFieldCounter = (fieldCounter ?? 0) != 0
        }
        if let show = try message.message(22), let field = try show.message(2) {
            fieldCounter = field.integer(1) ?? 0
            hasFieldCounter = true
        }
        if let edit = try message.message(21) {
            if !hasAppCounter { imeCounter = edit.integer(1) ?? 0 }
            if !hasFieldCounter { fieldCounter = edit.integer(2) ?? 0 }
        }
    }

    func key(_ code: Int, direction: UInt64 = 3) async throws {
        try await write(10, Message.integer(1, UInt64(code)) + Message.integer(2, direction))
    }

    func launch(_ url: String) async throws {
        try await write(90, Message.string(1, url))
    }

    func type(_ text: String) async throws -> Bool {
        guard features.contains(.ime), let imeCounter, let fieldCounter else { return false }
        let end = UInt64(text.utf16.count)
        let field = Message.integer(1, end) + Message.integer(2, end) + Message.string(3, text)
        let edit = Message.integer(1, 1) + Message.bytes(2, field)
        try await write(21, Message.integer(1, imeCounter) + Message.integer(2, fieldCounter) + Message.bytes(3, edit))
        return true
    }

    private func send(_ field: UInt64, _ value: Data) async throws {
        try await link.send(Message.bytes(field, value))
    }

    @MainActor private func write(_ field: UInt64, _ value: Data) async throws {
        try checkActive()
        try await send(field, value)
    }
}
