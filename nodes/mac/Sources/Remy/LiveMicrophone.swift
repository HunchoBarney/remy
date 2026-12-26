#if canImport(LiveKitWebRTC)
import AudioToolbox
import AVFoundation
import Foundation
import LiveKitWebRTC
import os

/// KAR-75 L3: the one microphone owner. LiveKit's
/// audio engine (the one WebRTC sends from) records from Asleep onward. Its
/// input runs through Remy rather than straight into WebRTC: the wake word
/// hears every buffer on the Mac, and the session's input track plays from
/// `relay`, which holds the request said in the same breath as the wake word.
final class LiveMicrophone: NSObject, LKRTCAudioDeviceModuleDelegate, @unchecked Sendable {
    private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "live")
    private static let sampleRate = 48_000.0
    static let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1)

    /// 10 s of backlog: wake (about 1.4 s), a pause, up to about 5 s of
    /// request and the settle still end before the relay's limit, so a long
    /// request is heard on the Mac rather than handed to Live unfinished.
    let relay = LiveInputRelay(sampleRate: LiveMicrophone.sampleRate, maxBehind: 10)
    /// Every input buffer, on the audio thread, for the wake word.
    var onInput: (@Sendable (AVAudioPCMBuffer, AVAudioTime) -> Void)?
    /// L7's copy of what the session heard, as 24 kHz PCM16.
    var recentSpeech: RecentSpeechAudio?

    /// The input node's first channel at its own rate, and the converter
    /// that brings it to 48 kHz for the relay when that rate differs.
    private var heardFormat = LiveMicrophone.format
    private var resampler: (converter: AVAudioConverter, out: AVAudioPCMBuffer)?
    private let channelMeter = OSAllocatedUnfairLock(initialState: ChannelMeter())

    /// Logs every input channel's level every 2 s, from the input node's own
    /// buffer list (before the tap keeps only the first channel), to see
    /// which one carries the voice.
    struct ChannelMeter {
        private static let log = Logger(subsystem: "com.karanvirkang.remy", category: "mic")
        private var sums: [Double] = []
        private var frames = 0
        private var since = ProcessInfo.processInfo.systemUptime

        mutating func add(_ buffers: UnsafeMutableAudioBufferListPointer, frames count: Int) {
            let channels = buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
            if sums.count != channels { sums = Array(repeating: 0, count: channels); frames = 0 }
            var channel = 0
            for buffer in buffers {
                let lanes = Int(buffer.mNumberChannels)
                guard let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { channel += lanes; continue }
                let available = min(count, Int(buffer.mDataByteSize) / MemoryLayout<Float>.size / max(lanes, 1))
                for lane in 0..<lanes {
                    var sum: Double = 0
                    for index in 0..<available { let sample = Double(data[index * lanes + lane]); sum += sample * sample }
                    sums[channel] += sum
                    channel += 1
                }
            }
            frames += count
            let now = ProcessInfo.processInfo.systemUptime
            guard now - since >= 2, frames > 0 else { return }
            let levels = sums.map { String(format: "%.0f", 10 * log10(max($0 / Double(frames), 1e-12))) }.joined(separator: " ")
            Self.log.notice("mic_levels dbfs=\(levels, privacy: .public) buffers=\(buffers.count, privacy: .public) frames=\(count, privacy: .public)")
            sums = Array(repeating: 0, count: channels)
            frames = 0
            since = now
        }
    }

    /// Takes the input node's first channel. Voice processing reports
    /// several identical channels (7 on a MacBook Pro); a mixer between the
    /// input node and this sink passed only silence (KAR-85), so the sink
    /// hangs straight off the input node, as AVAudioSinkNode expects. A sink
    /// doesn't convert, so a mic that isn't 48 kHz (AirPods, many USB mics)
    /// is resampled for the relay; the wake word converts on its own.
    private lazy var tap = AVAudioSinkNode { [weak self] timestamp, frames, list in
        guard let self, frames > 0, let heardFormat = self.heardFormat else { return noErr }
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: list))
        guard let data = buffers.first?.mData else { return noErr }
        var mono = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1,
                                   mDataByteSize: frames * UInt32(MemoryLayout<Float>.size), mData: data))
        guard let heard = AVAudioPCMBuffer(pcmFormat: heardFormat, bufferListNoCopy: &mono, deallocator: nil)
        else { return noErr }
        let host = timestamp.pointee.mHostTime
        let end = AVAudioTime.seconds(forHostTime: host) + Double(frames) / heard.format.sampleRate
        self.channelMeter.withLock { $0.add(buffers, frames: Int(frames)) }
        let relayed = self.resampler.map { Self.resample(heard, with: $0.converter, into: $0.out) } ?? heard
        guard let channel = relayed.floatChannelData?[0] else { return noErr }
        if self.relay.write(UnsafeBufferPointer(start: channel, count: Int(relayed.frameLength)), endingAt: end) {
            self.onInput?(heard, AVAudioTime(hostTime: host))
        }
        return noErr
    }

    /// Streams `buffer` through `converter` into `out`, which it returns.
    static func resample(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter,
                         into out: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        out.frameLength = 0
        var fed = false
        converter.convert(to: out, error: nil) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        return out
    }

    private lazy var feed = Self.format.map { format in
        AVAudioSourceNode(format: format) { [weak self] _, _, frames, list in
            let buffers = UnsafeMutableAudioBufferListPointer(list)
            for buffer in buffers {
                guard let data = buffer.mData else { continue }
                let out = UnsafeMutableBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: Int(frames))
                guard let self else { out.update(repeating: 0); continue }
                if self.relay.read(into: out), let recentSpeech = self.recentSpeech {
                    recentSpeech.append(Self.pcm16At24k(out))
                }
            }
            return noErr
        }
    }

    /// The session's input. WebRTC pulls its destination only through the
    /// input node's render, so the input node joins this mixer, muted, and
    /// carries the feed's relay playback along with it.
    private let sendMix = AVAudioMixerNode()

    /// 48 kHz float to 24 kHz PCM16, averaging each pair of samples.
    static func pcm16At24k(_ samples: UnsafeMutableBufferPointer<Float>) -> Data {
        var pcm = Data(count: samples.count / 2 * 2)
        pcm.withUnsafeMutableBytes { raw in
            let out = raw.bindMemory(to: Int16.self)
            for index in out.indices {
                let mean = (samples[index * 2] + samples[index * 2 + 1]) / 2
                out[index] = Int16(max(-1, min(1, mean)) * Float(Int16.max)).littleEndian
            }
        }
        return pcm
    }

    private var module: LKRTCAudioDeviceModule { WebRTCLiveTransport.factory.audioDeviceModule }
    private var inputUID = ""
    #if E2E
    /// The e2e flows speak to Remy with `say` through the Mac's own
    /// speakers, which echo cancellation removes as Remy's echo. An e2e
    /// build (`make e2e-app`) launched with `--e2e-no-echo-cancellation`
    /// bypasses voice processing so it hears them; every other build,
    /// the one customers get included, has no such flag.
    private static let bypassesEchoCancellation = ProcessInfo.processInfo.arguments.contains("--e2e-no-echo-cancellation")
    #endif
    private var running = false

    /// Standby moved to the built-in mic because the chosen or default input
    /// delivered only exact zeros (KAR-395), until the input changes.
    private(set) var usesBuiltInFallback = false
    /// The input that delivered only zeros; the fallback ends once the chosen or default input is another one.
    private var silentInput: String?

    /// The chosen microphone's Core Audio UID; empty for the system default.
    func useInput(uid: String) {
        inputUID = uid
        usesBuiltInFallback = false
        silentInput = nil
        if running { applyInput() }
    }

    /// The input this records from: the built-in mic under the fallback, else the chosen one or the default.
    var inputRoute: AudioRoute.Device? {
        usesBuiltInFallback ? AudioRoute.builtInInput() : AudioRoute.input(chosen: inputUID)
    }

    /// Moves to the built-in mic when the current input isn't it. False
    /// when it already is, there is none, or the fallback is already on.
    func fallBackToBuiltIn() -> Bool {
        guard !usesBuiltInFallback, let current = AudioRoute.input(chosen: inputUID), !current.builtIn,
              AudioRoute.builtInInput() != nil else { return false }
        usesBuiltInFallback = true
        silentInput = current.uid
        return true
    }

    /// Which of `ids` to record from: the chosen one, else the default (nil).
    static func inputIndex(for uid: String, ids: [String]) -> Int? {
        uid.isEmpty ? nil : ids.firstIndex(of: uid)
    }

    private func applyInput() {
        if usesBuiltInFallback, AudioRoute.input(chosen: inputUID)?.uid != silentInput {
            usesBuiltInFallback = false
            silentInput = nil
            Self.log.notice("mic_fallback_cleared the input changed")
        }
        let route = inputRoute
        let uid = usesBuiltInFallback ? route?.uid ?? inputUID : inputUID
        let devices = module.inputDevices
        let device = Self.inputIndex(for: uid, ids: devices.map(\.deviceId)).map { devices[$0] }
        if device == nil, !uid.isEmpty { Self.log.notice("live_microphone_missing using the default input") }
        _ = module.trySetInputDevice(device)
        Self.log.notice("mic_route transport=\(route?.transport ?? "none", privacy: .public) channels=\(route?.inputs ?? 0, privacy: .public) chosen=\(!self.inputUID.isEmpty, privacy: .public) fallback=\(self.usesBuiltInFallback, privacy: .public)")
    }

    /// Starts recording on LiveKit's engine, with no session open. Voice
    /// processing ducks other apps' audio by 18 dB by default for as long as
    /// it records, which Standby does all the time, so Remy ducks it the
    /// least macOS allows.
    func start() throws {
        guard !MicrophoneTestGuard.blocksRealMicrophone else {
            throw VoiceError("Unit tests don't open the microphone. Set JARVIS_LIVE_MIC=1 for a live test.")
        }
        guard Self.format != nil else { throw VoiceError("Couldn't create the microphone audio format.") }
        module.observer = self
        module.duckingLevel = .min
        applyInput()
        #if E2E
        if Self.bypassesEchoCancellation { module.isVoiceProcessingBypassed = true }
        #endif
        let status = module.initAndStartRecording()
        guard status == 0 else { throw VoiceError("Couldn't start the microphone (\(status)).") }
        if !running { relay.beginInput(at: ProcessInfo.processInfo.systemUptime) }
        running = true
    }

    func stop() {
        running = false
        relay.forget()
        _ = module.stopRecording()
    }

    // MARK: LKRTCAudioDeviceModuleDelegate

    func audioDeviceModule(_ module: LKRTCAudioDeviceModule,
                           didReceiveSpeechActivityEvent event: LKRTCSpeechActivityEvent) {}
    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didCreateEngine engine: AVAudioEngine) -> Int { 0 }
    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, willStartEngine engine: AVAudioEngine,
                           isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int { 0 }
    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didStopEngine engine: AVAudioEngine,
                           isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int { 0 }
    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didDisableEngine engine: AVAudioEngine,
                           isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int { 0 }

    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, willReleaseEngine engine: AVAudioEngine) -> Int {
        guard let feed else { return 0 }
        for node in [tap, feed, sendMix] as [AVAudioNode] where node.engine === engine { engine.detach(node) }
        return 0
    }

    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, engine: AVAudioEngine,
                           configureInputFromSource source: AVAudioNode?, toDestination destination: AVAudioNode,
                           format: AVAudioFormat, context: [AnyHashable: Any]) -> Int {
        let input = source?.outputFormat(forBus: 0)
        let rate = input?.sampleRate ?? Self.sampleRate
        guard let relayFormat = Self.format, let feed,
              let heardFormat = AVAudioFormat(standardFormatWithSampleRate: rate > 0 ? rate : Self.sampleRate, channels: 1)
        else { return Int(kAudioUnitErr_FormatNotSupported) }
        for node in [tap, feed, sendMix] as [AVAudioNode] where node.engine == nil { engine.attach(node) }
        self.heardFormat = heardFormat
        resampler = nil
        if heardFormat.sampleRate != relayFormat.sampleRate,
           let converter = AVAudioConverter(from: heardFormat, to: relayFormat),
           let out = AVAudioPCMBuffer(pcmFormat: relayFormat, frameCapacity: 16_384) {
            resampler = (converter, out)
        }
        if let source {
            engine.connect(source, to: [AVAudioConnectionPoint(node: tap, bus: 0), AVAudioConnectionPoint(node: sendMix, bus: 0)],
                           fromBus: 0, format: input)
            (source as? AVAudioMixing)?.destination(forMixer: sendMix, bus: 0)?.volume = 0
        }
        engine.connect(feed, to: sendMix, fromBus: 0, toBus: 1, format: relayFormat)
        engine.connect(sendMix, to: destination, format: format)
        Self.log.notice("live_microphone_configured input=\(source != nil, privacy: .public) rate=\(format.sampleRate, privacy: .public) inputRate=\(input?.sampleRate ?? 0, privacy: .public) channels=\(input?.channelCount ?? 0, privacy: .public)")
        return 0
    }

    func audioDeviceModule(_ module: LKRTCAudioDeviceModule, engine: AVAudioEngine,
                           configureOutputFromSource source: AVAudioNode, toDestination destination: AVAudioNode?,
                           format: AVAudioFormat, context: [AnyHashable: Any]) -> Int {
        if let destination { engine.connect(source, to: destination, format: format) }
        return 0
    }

    func audioDeviceModuleDidUpdateDevices(_ module: LKRTCAudioDeviceModule) {}
}
#endif
