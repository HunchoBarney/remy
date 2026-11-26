// The spike's eyes: no input and no prompts. Reads the Mirroring window's id,
// the pointer's position and the front app, the person's idle time, and the
// text Vision finds in a capture.
import AppKit
import IOKit
import Vision

let args = CommandLine.arguments.dropFirst()
switch args.first {
case "mirroring":
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.ScreenContinuity").first else { print("not-running"); exit(0) }
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
    let shown = windows.first { ($0[kCGWindowOwnerPID] as? Int32) == app.processIdentifier && ($0[kCGWindowLayer] as? Int) == 0 }
    if let id = shown?[kCGWindowNumber] as? Int { print("\(app.processIdentifier) \(id)") } else { print("hidden") }
case "state":
    let point = NSEvent.mouseLocation
    print("\(Int(point.x)),\(Int(point.y)) \(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "none")")
case "idle":
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
    let value = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
    print(Int(((value as? NSNumber)?.doubleValue ?? 0) / 1_000_000_000))
case "ocr":
    guard let path = args.dropFirst().first, let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { print("{\"width\":0,\"height\":0,\"lines\":[]}"); exit(1) }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    let (w, h) = (Double(image.width), Double(image.height))
    let lines = (request.results ?? []).compactMap { o -> [String: Any]? in
        guard let text = o.topCandidates(1).first?.string else { return nil }
        let b = o.boundingBox
        return ["text": text, "x": Int(b.midX * w), "y": Int((1 - b.midY) * h), "h": Int(b.height * h)]
    }
    print(String(data: try JSONSerialization.data(withJSONObject: ["width": Int(w), "height": Int(h), "lines": lines]), encoding: .utf8)!)
default:
    print("usage: helper mirroring | state | idle | ocr <png>")
    exit(2)
}
