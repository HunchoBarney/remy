import AppKit
import Foundation
import IOKit
import Vision

/// The phone tool's hands on the real Mac: the Mirroring window from the
/// window server, captures and background input through cua-driver (Remy's
/// own child, so Remy's Screen Recording and Accessibility), text through
/// Vision on the Mac, the person's idle time from IOKit, and the clipboard.
/// Captures go to a temporary file that's deleted as soon as it's read.
@MainActor
final class LivePhoneHands: PhoneHands {
    typealias Call = (String, [String: JSONValue]) async throws -> CuaToolResult
    private let call: Call
    private let session: String

    init(session: String, call: @escaping Call) {
        self.session = session
        self.call = call
    }

    func window() -> PhoneWindow {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: Phone.bundleID).first else { return .notRunning }
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
        let shown = windows.first { window in
            guard (window[kCGWindowOwnerPID] as? Int32) == app.processIdentifier, (window[kCGWindowLayer] as? Int) == 0,
                  let bounds = window[kCGWindowBounds] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return false }
            return frame.width > 100 && frame.height > 100
        }
        guard let shown, let id = shown[kCGWindowNumber] as? Int else { return .hidden }
        return .shown(pid: app.processIdentifier, window: id)
    }

    private func target(_ pid: Int32, _ window: Int) -> [String: JSONValue] {
        ["pid": .number(Double(pid)), "window_id": .number(Double(window)), "session": .string(session)]
    }

    func capture(pid: Int32, window: Int) async throws -> (png: Data, image: CGImage) {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-phone-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }
        _ = try await call("get_window_state", target(pid, window).merging([
            "include_accessibility_tree": .bool(false), "max_image_dimension": .number(0), "screenshot_out_file": .string(file.path)]) { $1 })
        let png = try Data(contentsOf: file)
        guard let source = CGImageSourceCreateWithData(png as CFData, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            throw DriverConnectionError.remote("cua-driver returned no capture of iPhone Mirroring.")
        }
        return (png, image)
    }

    func recognize(_ image: CGImage) async throws -> [PhoneText] {
        try await Self.recognize(image)
    }

    /// Vision's accurate text recognition, without language correction so
    /// codes and numbers come back as shown.
    nonisolated static func recognize(_ image: CGImage) async throws -> [PhoneText] {
        try await Task.detached(priority: .userInitiated) {
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try VNImageRequestHandler(cgImage: image).perform([request])
            let (width, height) = (Double(image.width), Double(image.height))
            return (request.results ?? []).compactMap { observation -> PhoneText? in
                guard let text = observation.topCandidates(1).first?.string, !text.isEmpty else { return nil }
                let box = observation.boundingBox
                return PhoneText(text: text, box: CGRect(x: box.minX * width, y: (1 - box.maxY) * height, width: box.width * width, height: box.height * height))
            }
        }.value
    }

    func tap(pid: Int32, window: Int, at point: CGPoint) async throws {
        _ = try await call("click", target(pid, window).merging(["x": .number(point.x), "y": .number(point.y)]) { $1 })
    }

    func drag(pid: Int32, window: Int, from: CGPoint, to: CGPoint, ms: Int, foreground: Bool) async throws {
        _ = try await call("drag", target(pid, window).merging([
            "from_x": .number(from.x), "from_y": .number(from.y), "to_x": .number(to.x), "to_y": .number(to.y),
            "duration_ms": .number(Double(ms)), "delivery_mode": .string(foreground ? "foreground" : "background")]) { $1 })
    }

    func scroll(pid: Int32, window: Int, at point: CGPoint, direction: String, amount: Int) async throws {
        _ = try await call("scroll", target(pid, window).merging([
            "x": .number(point.x), "y": .number(point.y), "direction": .string(direction), "amount": .number(Double(amount))]) { $1 })
    }

    func type(pid: Int32, window: Int, _ text: String) async throws {
        _ = try await call("type_text", target(pid, window).merging(["text": .string(text)]) { $1 })
    }

    func press(pid: Int32, window: Int, keys: [String]) async throws {
        if keys.count == 1 {
            _ = try await call("press_key", target(pid, window).merging(["key": .string(keys[0])]) { $1 })
        } else {
            _ = try await call("hotkey", target(pid, window).merging(["keys": .array(keys.map { .string($0) })]) { $1 })
        }
    }

    var macOS: OperatingSystemVersion { ProcessInfo.processInfo.operatingSystemVersion }

    func idleSeconds() -> Double {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
        guard service != 0 else { return 0 }
        defer { IOObjectRelease(service) }
        let value = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
        return ((value as? NSNumber)?.doubleValue ?? 0) / 1_000_000_000
    }

    var clipboardCount: Int { NSPasteboard.general.changeCount }

    func clipboardItems() -> [[String: Data]] {
        (NSPasteboard.general.pasteboardItems ?? []).map { item in
            Dictionary(uniqueKeysWithValues: item.types.compactMap { type in item.data(forType: type).map { (type.rawValue, $0) } })
        }
    }

    func restoreClipboard(_ items: [[String: Data]]) {
        let board = NSPasteboard.general
        board.clearContents()
        let restored = items.map { saved in
            let item = NSPasteboardItem()
            for (type, data) in saved { item.setData(data, forType: NSPasteboard.PasteboardType(type)) }
            return item
        }
        if !restored.isEmpty { board.writeObjects(restored) }
    }

    func pause(ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }
}
