import Accelerate
import AVFoundation
import CoreAudio
import Foundation

/// Whether Standby's microphone feed can still wake Remy. It goes deaf with
/// Listen on in two ways: buffers stop arriving, or they keep arriving with
/// every sample exactly zero. The second is what a Bluetooth headset's mic
/// does when its hands-free link never starts (KAR-395); a real microphone
/// always carries some noise, so exact zeros are never a quiet room.
struct MicHealth: Equatable {
    static let stoppedFor: TimeInterval = 3
    static let silentFor: TimeInterval = 4
    /// Restarts in a row that brought no sound back before Remy stops
    /// restarting for silence, so a muted input isn't restarted forever.
    static let silentRestarts = 3

    private(set) var heardAt: TimeInterval
    private(set) var signalAt: TimeInterval
    private(set) var silentRecoveries = 0

    init(now: TimeInterval) {
        heardAt = now
        signalAt = now
    }

    mutating func heard(silent: Bool, at now: TimeInterval) {
        heardAt = now
        guard !silent else { return }
        signalAt = now
        silentRecoveries = 0
    }

    /// The microphone was just (re)started: give it its full allowance again.
    mutating func restarted(at now: TimeInterval) {
        heardAt = now
        signalAt = now
    }

    mutating func recovered(_ problem: Problem, at now: TimeInterval) {
        if problem == .digitalSilence { silentRecoveries += 1 }
        restarted(at: now)
    }

    func problem(at now: TimeInterval) -> Problem? {
        if now - heardAt > Self.stoppedFor { return .noInput }
        if now - signalAt > Self.silentFor, silentRecoveries < Self.silentRestarts { return .digitalSilence }
        return nil
    }

    enum Problem: String {
        case noInput = "no_input"
        case digitalSilence = "digital_silence"
    }

    /// Whether every sample of the buffer's first channel is exactly zero.
    static func silent(_ buffer: AVAudioPCMBuffer) -> Bool {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return true }
        var peak: Float = 0
        vDSP_maxmgv(samples, 1, &peak, vDSP_Length(buffer.frameLength))
        return peak == 0
    }
}

/// The Core Audio input devices, for the route log and the built-in fallback.
enum AudioRoute {
    struct Device: Equatable {
        let uid: String
        let transport: String
        let inputs: Int
        var builtIn: Bool { transport == "bltn" }
    }

    static var defaultInputID: AudioObjectID? {
        guard let id: AudioObjectID = property(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice),
              id != kAudioObjectUnknown else { return nil }
        return id
    }

    static func watchDefaultInput(_ changed: @escaping @MainActor @Sendable () -> Void) -> (() -> Void)? {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        let listener: AudioObjectPropertyListenerBlock = { _, _ in MainActor.assumeIsolated { changed() } }
        guard AudioObjectAddPropertyListenerBlock(system, &address, .main, listener) == noErr else { return nil }
        return { _ = AudioObjectRemovePropertyListenerBlock(system, &address, .main, listener) }
    }

    /// The device the chosen UID names, else the system default input.
    static func input(chosen uid: String) -> Device? {
        if !uid.isEmpty, let chosen = inputs().first(where: { $0.uid == uid }) { return chosen }
        return defaultInputID.flatMap(device)
    }

    static func builtInInput() -> Device? { inputs().first(where: \.builtIn) }

    static func inputs() -> [Device] {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return [] }
        return ids.compactMap(device).filter { $0.inputs > 0 }
    }

    private static func device(_ id: AudioObjectID) -> Device? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var uid: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &uid) == noErr, let uid else { return nil }
        let transport: UInt32 = property(id, kAudioDevicePropertyTransportType) ?? 0
        return Device(uid: uid.takeRetainedValue() as String, transport: fourCharacters(transport), inputs: inputChannels(id))
    }

    private static func inputChannels(_ id: AudioObjectID) -> Int {
        var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioObjectPropertyScopeInput,
                                                 mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &address, 0, nil, &size) == noErr, size > 0 else { return 0 }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, raw) == noErr else { return 0 }
        return UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self)).reduce(0) { $0 + Int($1.mNumberChannels) }
    }

    private static func property<T>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> T? {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var size = UInt32(MemoryLayout<T>.size)
        let value = UnsafeMutablePointer<T>.allocate(capacity: 1)
        defer { value.deallocate() }
        guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, value) == noErr else { return nil }
        return value.pointee
    }

    /// "blue" for Bluetooth, "bltn" for built-in, "usb " for USB.
    static func fourCharacters(_ code: UInt32) -> String {
        String(decoding: [24, 16, 8, 0].map { UInt8((code >> UInt32($0)) & 0xFF) }, as: UTF8.self)
    }
}
