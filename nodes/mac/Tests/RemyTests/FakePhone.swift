import AppKit
import Foundation
@testable import Remy

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
}

/// A fake iPhone behind a fake Mirroring window: named screens of text, and
/// what each tap, key, typed line, scroll or swipe turns the screen into.
/// It records every input so a test can check nothing consequential ran.
@MainActor
final class FakePhone: PhoneHands {
    struct Screen {
        var lines: [String]
        /// A tapped label (the whole line) and the screen it opens.
        var taps: [String: String] = [:]
        /// The screen after typing, after Return, after a scroll or swipe, after a long press.
        var typed: String?
        var returned: String?
        var scrolled: String?
        var held: String?
    }

    static let size = CGSize(width: 600, height: 1300)
    var screens: [String: Screen]
    var current: String
    var state: PhoneWindow = .shown(pid: 4242, window: 77)
    var macOS = OperatingSystemVersion(majorVersion: 26, minorVersion: 2, patchVersion: 0)
    var idle = 0.0
    /// Whether a background long press or drag lands; when false only a foreground one does.
    var backgroundGestures = true
    /// Whether typing puts the text on the clipboard, as a paste fallback would.
    var typingUsesClipboard = false
    var clipboard: [[String: Data]] = [["public.utf8-plain-text": Data("his own clipboard".utf8)]]
    var clipboardCount = 1
    private(set) var log: [String] = []
    var typedText = ""

    init(_ screens: [String: Screen], start: String) {
        self.screens = screens
        self.screens["home"] = self.screens["home"] ?? Screen(lines: ["Settings", "Phone", "Messages"])
        self.screens["spotlight"] = self.screens["spotlight"] ?? Screen(lines: ["Search"])
        self.screens["switcher"] = self.screens["switcher"] ?? Screen(lines: ["App Switcher"])
        current = start
    }

    /// The lines laid out top to bottom; "text@x,y" puts one at a point.
    static func texts(_ lines: [String], from first: Int = 0, height: Double = 36) -> [PhoneText] {
        lines.enumerated().map { offset, line in
            let index = first + offset
            let parts = line.split(separator: "@", maxSplits: 1).map(String.init)
            var center = CGPoint(x: 300, y: 160 + Double(index) * 90)
            if parts.count == 2 {
                let xy = parts[1].split(separator: ",").compactMap { Double($0) }
                if xy.count == 2 { center = CGPoint(x: xy[0], y: xy[1]) }
            }
            let width = Double(max(parts[0].count, 2)) * 14
            return PhoneText(text: parts[0], box: CGRect(x: center.x - width / 2, y: center.y - height / 2, width: width, height: height))
        }
    }

    /// Spotlight shows what was typed in its field, in larger type than the
    /// app labels in its results.
    var shown: [PhoneText] {
        guard current == "spotlight", !typedText.isEmpty else { return Self.texts(screens[current]?.lines ?? []) }
        return Self.texts(["Search", typedText], height: 44) + Self.texts(screens["spotlight:" + typedText.lowercased()]?.lines ?? [], from: 2, height: 26)
    }

    func go(_ next: String?) { if let next { current = next } }

    func window() -> PhoneWindow { state }

    func capture(pid: Int32, window: Int) async throws -> (png: Data, image: CGImage) {
        let context = CGContext(data: nil, width: Int(Self.size.width), height: Int(Self.size.height), bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        return (Data("png:\(current)".utf8), context.makeImage()!)
    }

    func recognize(_ image: CGImage) async throws -> [PhoneText] { shown }

    func tap(pid: Int32, window: Int, at point: CGPoint) async throws {
        let hit = shown.first { $0.box.insetBy(dx: -8, dy: -8).contains(point) }
        log.append("tap " + (hit?.text ?? "(\(Int(point.x)),\(Int(point.y)))"))
        if current == "spotlight", let hit, let screen = screens.keys.first(where: { $0.lowercased() == hit.text.lowercased() }) {
            typedText = ""
            return go(screen)
        }
        go(hit.flatMap { screens[current]?.taps[$0.text] } ?? screens[current]?.taps["(\(Int(point.x)),\(Int(point.y)))"])
    }

    func drag(pid: Int32, window: Int, from: CGPoint, to: CGPoint, ms: Int, foreground: Bool) async throws {
        log.append("\(from == to ? "hold" : "drag")\(foreground ? " foreground" : "")")
        if from == to, foreground || backgroundGestures { go(screens[current]?.held) }
        if from != to, foreground || backgroundGestures { go(screens[current]?.scrolled) }
    }

    func scroll(pid: Int32, window: Int, at point: CGPoint, direction: String, amount: Int) async throws {
        log.append("scroll \(direction)")
        go(screens[current]?.scrolled)
    }

    func type(pid: Int32, window: Int, _ text: String) async throws {
        log.append("type \(text)")
        if typingUsesClipboard {
            clipboard = [["public.utf8-plain-text": Data(text.utf8)]]
            clipboardCount += 1
        }
        if current == "spotlight" { typedText = text; return }
        if let next = screens[current]?.typed {
            go(next)
        } else {
            screens[current]?.lines.append(text)
        }
    }

    func press(pid: Int32, window: Int, keys: [String]) async throws {
        log.append("keys " + keys.joined(separator: "+"))
        switch keys {
        case ["cmd", "1"]: typedText = ""; go("home")
        case ["cmd", "2"]: go("switcher")
        case ["cmd", "3"]: typedText = ""; go("spotlight")
        case ["return"]: go(screens[current]?.returned)
        default: break
        }
    }

    func idleSeconds() -> Double { idle }
    func clipboardItems() -> [[String: Data]] { clipboard }
    func restoreClipboard(_ items: [[String: Data]]) {
        clipboard = items
        clipboardCount += 1
        log.append("clipboard restored")
    }
    func pause(ms: Int) async {}

    /// Whether the log shows a tap on this label.
    func tapped(_ label: String) -> Bool { log.contains("tap " + label) }
}

/// Drives the fake phone the way the brain does: a consent answer is held
/// until the person's yes or no, and a yes repeats the step with the question approved.
@MainActor
final class PhoneDriver {
    let phone: FakePhone
    var settings = PhoneSettings(enabled: true)
    let tool = Phone()
    private var asked: Set<String> = []
    private(set) var questions: [String] = []

    init(_ phone: FakePhone) { self.phone = phone }

    func call(_ name: String, _ args: [String: JSONValue] = [:]) async -> NodeResult {
        await tool.run(name, args, hands: phone, settings: settings, confirm: { [unowned self] question in
            if args["approved"]?.string == question, self.asked.remove(question) != nil { return nil }
            self.asked.insert(question)
            self.questions.append(question)
            return NodeResult(ok: false, consent: question)
        }, claim: { _ in })
    }

    /// A step, then, when it asked, the same step after the person's answer.
    func call(_ name: String, _ args: [String: JSONValue] = [:], yes: Bool) async -> NodeResult {
        let first = await call(name, args)
        guard let question = first.consent, yes else { return first }
        return await call(name, args.merging(["approved": .string(question)]) { $1 })
    }
}
