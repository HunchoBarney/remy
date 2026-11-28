import CoreAudio
import Foundation

/// Whether another app is playing sound, from Core Audio's process list: a video, a call or music the microphone
/// could hear. A spoken yes or command counts only when the room is quiet (KAR-308 voice rule).
enum RoomAudio {
    /// True when any process but Remy's own has its output running, nil when the Mac can't say, which counts as playing.
    static func othersPlaying() -> Bool? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        let system = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
        var processes = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) == noErr else { return nil }
        let me = ProcessInfo.processInfo.processIdentifier
        for process in processes {
            guard let pid: pid_t = value(process, kAudioProcessPropertyPID), let running: UInt32 = value(process, kAudioProcessPropertyIsRunningOutput) else {
                return nil
            }
            if pid != me, running != 0 { return true }
        }
        return false
    }

    private static func value<Value>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> Value? {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size = UInt32(MemoryLayout<Value>.size)
        let storage = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<Value>.alignment)
        defer { storage.deallocate() }
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, storage) == noErr, size == MemoryLayout<Value>.size else { return nil }
        return storage.load(as: Value.self)
    }
}
