import CoreAudio
import Foundation

struct RoomAudioHistory {
    private var playing = true
    private var lastPossibleOutput = -TimeInterval.infinity

    mutating func sample(_ outputRunning: Bool?, at now: TimeInterval, changed: Bool = false) {
        if changed || playing || outputRunning != false { lastPossibleOutput = now }
        playing = outputRunning != false
    }

    func wasQuiet(since start: TimeInterval) -> Bool { !playing && lastPossibleOutput < start }
}

final class RoomAudio: @unchecked Sendable {
    static let shared = RoomAudio()
    private let queue = DispatchQueue(label: "com.karanvirkang.remy.room-audio")
    private let me = ProcessInfo.processInfo.processIdentifier
    private var history = RoomAudioHistory()
    private var watched: Set<AudioObjectID> = []
    private var watchingList = false

    private init() {}

    func start() { queue.async { self.refresh() } }

    func wasQuiet(since start: TimeInterval) -> Bool {
        queue.sync {
            refresh()
            return history.wasQuiet(since: start)
        }
    }

    private func refresh(changed: Bool = false) {
        let output = readOutput()
        history.sample(output, at: ProcessInfo.processInfo.systemUptime, changed: changed)
    }

    private func readOutput() -> Bool? {
        let system = AudioObjectID(kAudioObjectSystemObject)
        if !watchingList {
            var list = Self.address(kAudioHardwarePropertyProcessObjectList)
            guard AudioObjectAddPropertyListenerBlock(system, &list, queue, { [weak self] _, _ in
                self?.refresh(changed: true)
            }) == noErr else { return nil }
            watchingList = true
        }
        var list = Self.address(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        let stride = MemoryLayout<AudioObjectID>.stride
        guard AudioObjectGetPropertyDataSize(system, &list, 0, nil, &size) == noErr, Int(size) % stride == 0 else { return nil }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / stride)
        if !ids.isEmpty {
            let read = ids.withUnsafeMutableBytes { buffer in
                guard let address = buffer.baseAddress else { return false }
                return AudioObjectGetPropertyData(system, &list, 0, nil, &size, address) == noErr
            }
            guard read, Int(size) % stride == 0, Int(size) / stride <= ids.count else { return nil }
        }
        let processes = ids.prefix(Int(size) / stride)
        watched.formIntersection(processes)
        var playing = false
        for process in processes {
            guard let pid = Self.value(process, kAudioProcessPropertyPID) else { return nil }
            guard Int32(bitPattern: pid) != me else { continue }
            if !watched.contains(process) {
                var running = Self.address(kAudioProcessPropertyIsRunningOutput)
                guard AudioObjectAddPropertyListenerBlock(process, &running, queue, { [weak self] _, _ in
                    self?.refresh(changed: true)
                }) == noErr else { return nil }
                watched.insert(process)
            }
            guard let running = Self.value(process, kAudioProcessPropertyIsRunningOutput) else { return nil }
            playing = playing || running != 0
        }
        return playing
    }

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    }

    private static func value(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var address = address(selector)
        var number: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &number) == noErr,
              size == MemoryLayout<UInt32>.size else { return nil }
        return number
    }
}
