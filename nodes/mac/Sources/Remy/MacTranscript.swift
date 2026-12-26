import AVFoundation
import Foundation
import os
import Speech

/// What the Mac heard of one request.
struct MacHeard: Equatable, Sendable {
    let text: String
    /// Apple's word confidence, 0–1, averaged over the characters.
    let confidence: Double
    /// When its last word ended, in seconds from the capture's start.
    var end: TimeInterval? = nil
}

/// Apple's SpeechAnalyzer fed as the person speaks, so a request's words are
/// ready a moment after they stop (copied from the Swift app's
/// StreamingMacTranscript). Its model stays loaded for the app's lifetime.
/// It never downloads a model; without the model or the Speech Recognition
/// permission it hears nothing and every wake goes to Live.
@MainActor
final class StreamingMacTranscript {
    private let feed: AsyncStream<[Float]>.Continuation
    private let work: Task<MacHeard?, Never>
    private let latest = OSAllocatedUnfairLock(initialState: "")

    /// The words so far, Apple's first guess at the newest ones included.
    var soFar: String { latest.withLock { $0 } }

    /// The wake phrase may still be in the first `wake` seconds, where Apple
    /// can hear the name as another word: a word that began there and ends
    /// its clause, or a "hey", is dropped.
    init(sampleRate: Double, name: String, wake: TimeInterval) {
        let (samples, feed) = AsyncStream<[Float]>.makeStream()
        self.feed = feed
        let latest = latest
        work = Task.detached(priority: .userInitiated) {
            await Self.transcribe(samples, sampleRate: sampleRate, name: name, wake: wake, latest: latest)
        }
    }

    /// A capture abandoned before `finish` still ends its analyzer.
    deinit {
        feed.finish()
    }

    func hear(_ samples: [Float]) {
        guard !samples.isEmpty else { return }
        feed.yield(samples)
    }

    func finish() async -> MacHeard? {
        feed.finish()
        return await work.value
    }

    /// The words once the last samples are in, or nil once `seconds` pass:
    /// a late transcript is dropped and the request goes to Live.
    func finish(rest: [Float], within seconds: TimeInterval) async -> MacHeard? {
        hear(rest)
        let answer = FirstAnswer()
        return await withCheckedContinuation { continuation in
            answer.continuation = continuation
            Task { answer.finish(await self.finish()) }
            Task { try? await Task.sleep(for: .seconds(seconds)); answer.finish(nil) }
        }
    }

    @MainActor private final class FirstAnswer {
        var continuation: CheckedContinuation<MacHeard?, Never>?
        func finish(_ heard: MacHeard?) {
            continuation?.resume(returning: heard)
            continuation = nil
        }
    }

    /// Turns single commands on the Mac on (KAR-267). Off by default: every
    /// wake goes to Live and Speech Recognition is never asked for.
    /// `defaults write com.karanvirkang.remy voice.onMac -bool true`, then turn Listen off and on.
    nonisolated static let flag = "voice.onMac"

    /// Warms an installed speech model without requesting access unless the caller explicitly asks.
    nonisolated static func prepare(_ defaults: UserDefaults = .standard, allowAuthorization: Bool = false) async -> Bool {
        guard defaults.bool(forKey: flag) else { return false }
        if allowAuthorization, SFSpeechRecognizer.authorizationStatus() == .notDetermined, !MicrophoneTestGuard.blocksRealMicrophone {
            _ = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
            }
        }
        guard let (transcriber, analyzer) = await analyzer() else { return false }
        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
        try? await analyzer.prepareToAnalyze(in: format)
        await analyzer.cancelAndFinishNow()
        return true
    }

    private nonisolated static func analyzer() async -> (SpeechTranscriber, SpeechAnalyzer)? {
        guard !MicrophoneTestGuard.blocksRealMicrophone, SFSpeechRecognizer.authorizationStatus() == .authorized,
              SpeechTranscriber.isAvailable,
              let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current),
              await SpeechTranscriber.installedLocales.contains(where: {
                  $0.identifier(.bcp47) == locale.identifier(.bcp47)
              }) else { return nil }
        let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults],
                                            attributeOptions: [.transcriptionConfidence, .audioTimeRange])
        let analyzer = SpeechAnalyzer(modules: [transcriber],
                                      options: .init(priority: .userInitiated, modelRetention: .processLifetime))
        return (transcriber, analyzer)
    }

    private nonisolated static func transcribe(_ samples: AsyncStream<[Float]>, sampleRate: Double, name: String,
                                               wake: TimeInterval, latest: OSAllocatedUnfairLock<String>) async -> MacHeard? {
        guard let (transcriber, analyzer) = await analyzer(),
              let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]),
              let source = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1,
                                         interleaved: false),
              let converter = AVAudioConverter(from: source, to: format) else {
            for await _ in samples {}
            return nil
        }
        let results = Task {
            var text = ""
            var weighted = 0.0
            var counted = 0
            var leading = true
            var end: TimeInterval?
            for try await result in transcriber.results {
                guard result.isFinal else {
                    var guess = ""
                    var guessing = leading
                    for run in result.text.runs {
                        let words = String(result.text[run.range].characters)
                        let next = result.text.characters[run.range.upperBound...].first { !$0.isWhitespace }
                        if guessing, let range = run.audioTimeRange, range.start.seconds < wake,
                           isWakeLike(words, before: next) { continue }
                        if words.contains(where: { $0.isLetter || $0.isNumber }) { guessing = false }
                        guess += words
                    }
                    let heard = text + guess
                    latest.withLock { $0 = heard }
                    continue
                }
                defer {
                    let heard = text
                    latest.withLock { $0 = heard }
                }
                for run in result.text.runs {
                    let words = String(result.text[run.range].characters)
                    let next = result.text.characters[run.range.upperBound...].first { !$0.isWhitespace }
                    if leading, let range = run.audioTimeRange, range.start.seconds < wake,
                       isWakeLike(words, before: next) { continue }
                    if words.contains(where: { $0.isLetter || $0.isNumber }) {
                        leading = false
                        if let range = run.audioTimeRange { end = range.end.seconds }
                    }
                    text += words
                    guard let confidence = run.transcriptionConfidence else { continue }
                    weighted += confidence * Double(words.count)
                    counted += words.count
                }
            }
            return (text, counted > 0 ? weighted / Double(counted) : 0, end)
        }
        let (inputs, input) = AsyncStream<AnalyzerInput>.makeStream()
        do {
            let context = AnalysisContext()
            context.contextualStrings = [.general: [name, "Hey \(name)"] + vocabulary]
            try await analyzer.setContext(context)
            try await analyzer.start(inputSequence: inputs)
            for await chunk in samples {
                if let buffer = convert(chunk, from: source, with: converter) { input.yield(AnalyzerInput(buffer: buffer)) }
            }
            input.finish()
            try await analyzer.finalizeAndFinishThroughEndOfInput()
        } catch {
            input.finish()
            results.cancel()
            await analyzer.cancelAndFinishNow()
            return nil
        }
        guard let (text, confidence, end) = try? await results.value else { return nil }
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return words.isEmpty ? nil : MacHeard(text: words, confidence: confidence, end: end)
    }

    /// The words a command opens with, plus the Mac's stock apps, so Apple
    /// hears "minimize Spotify" where a request starts.
    private nonisolated static let vocabulary: [String] = {
        let apps = ["/System/Applications", "/System/Applications/Utilities", "/Applications"].flatMap {
            ((try? FileManager.default.contentsOfDirectory(atPath: $0)) ?? [])
                .filter { $0.hasSuffix(".app") }.map { String($0.dropLast(4)) }
        }
        return Array(Set(LaneCommand.openers + apps)).sorted()
    }()

    private nonisolated static func isWakeLike(_ words: String, before next: Character?) -> Bool {
        let word = words.trimmingCharacters(in: .whitespaces)
        if ["hey", "ok", "okay"].contains(word.lowercased().trimmingCharacters(in: .punctuationCharacters)) { return true }
        return word.last.map { ",.!?".contains($0) } == true || next.map { ",.!?".contains($0) } == true
    }

    /// One chunk through a converter that keeps its state between chunks.
    private nonisolated static func convert(_ chunk: [Float], from source: AVAudioFormat,
                                            with converter: AVAudioConverter) -> AVAudioPCMBuffer? {
        guard !chunk.isEmpty,
              let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(chunk.count)),
              let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(
                  Double(chunk.count) * converter.outputFormat.sampleRate / source.sampleRate) + 1024) else { return nil }
        input.frameLength = input.frameCapacity
        guard let channel = input.floatChannelData?[0] else { return nil }
        channel.update(from: chunk, count: chunk.count)
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if supplied { inputStatus.pointee = .noDataNow; return nil }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        return status == .error || output.frameLength == 0 ? nil : output
    }
}
