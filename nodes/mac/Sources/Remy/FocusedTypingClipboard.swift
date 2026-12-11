import AppKit

@MainActor
final class FocusedTypingClipboard {
    private static let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
    private static let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
    private static let limit = 32 * 1024 * 1024
    private static let text: Set<NSPasteboard.PasteboardType> = [.string, .html, .rtf, .rtfd, .init("com.apple.webarchive")]
    private static let media: Set<NSPasteboard.PasteboardType> = [.png, .tiff, .pdf, .URL, .fileURL, .init("public.jpeg"), .init("public.url-name")]
    private let board: NSPasteboard
    private let change: Int
    private var saved: [[NSPasteboard.PasteboardType: NSMutableData]]
    private var installed: Int?
    private let marker = Data(UUID().uuidString.utf8)
    private var hasPayload = false
    private var restoration: [NSPasteboardItem] = []

    init?(_ board: NSPasteboard) {
        self.board = board
        change = board.changeCount
        saved = []
        guard let items = board.pasteboardItems else { return nil }
        var total = 0
        for item in items {
            let types = Set(item.types)
            let understood = types.allSatisfy { Self.text.contains($0) || Self.media.contains($0) || $0.rawValue.hasPrefix("org.chromium.") }
            let safeText = types.isDisjoint(with: Self.text) || item.string(forType: .string).map(Self.ordinaryText) == true
            guard understood, safeText else { wipe(); return nil }
            var data: [NSPasteboard.PasteboardType: NSMutableData] = [:]
            for type in item.types {
                guard let value = item.data(forType: type), total + value.count <= Self.limit else {
                    saved.append(data); wipe(); return nil
                }
                total += value.count
                data[type] = NSMutableData(data: value)
            }
            saved.append(data)
        }
        for types in saved {
            let item = NSPasteboardItem()
            guard types.allSatisfy({ item.setData($0.value as Data, forType: $0.key) }) else { wipe(); return nil }
            restoration.append(item)
        }
        guard board.changeCount == change else { wipe(); return nil }
    }

    nonisolated static func ordinaryText(_ text: String) -> Bool {
        guard text.utf8.count <= 16 * 1024 else { return false }
        let lower = text.lowercased()
        guard !["private key", "password", "passcode", "api key", "apikey", "bearer ", "token=", "secret="].contains(where: lower.contains) else { return false }
        return !text.split(whereSeparator: \.isWhitespace).contains {
            $0.count >= 12 && ($0.hasPrefix("eyJ") || ($0.contains(where: \.isUppercase) && $0.contains(where: \.isLowercase) && $0.contains(where: \.isNumber)))
        }
    }

    func install(_ text: String) -> Bool {
        let item = NSPasteboardItem()
        guard item.setString(text, forType: .string), item.setData(marker, forType: Self.transient),
              item.setData(Data(), forType: Self.concealed), board.changeCount == change else { return false }
        let cleared = board.prepareForNewContents(with: .currentHostOnly)
        guard cleared == change + 1, board.changeCount == cleared else { return false }
        installed = cleared
        guard board.writeObjects([item]) else { return false }
        installed = board.changeCount
        hasPayload = true
        return ownsClipboard
    }

    var ownsClipboard: Bool {
        guard let installed, installed == board.changeCount else { return false }
        if !hasPayload { return true }
        return board.pasteboardItems?.first?.data(forType: Self.transient) == marker && board.changeCount == installed
    }

    @discardableResult
    func restore() -> Bool {
        defer { wipe() }
        guard let installed, ownsClipboard else { return true }
        let cleared = board.prepareForNewContents(with: .currentHostOnly)
        guard cleared == installed + 1, board.changeCount == cleared else { return false }
        return restoration.isEmpty || board.writeObjects(restoration)
    }

    private func wipe() {
        for types in saved {
            for bytes in types.values { bytes.resetBytes(in: NSRange(location: 0, length: bytes.length)) }
        }
        saved.removeAll()
        restoration.removeAll()
    }
}
