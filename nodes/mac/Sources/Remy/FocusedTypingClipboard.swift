import AppKit

@MainActor
final class FocusedTypingClipboard {
    private static let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
    private static let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
    private static let ordinary: Set<NSPasteboard.PasteboardType> = [.string, .html, .rtf]
    private let board: NSPasteboard
    private let change: Int
    private var saved: [[NSPasteboard.PasteboardType: NSMutableData]]
    private var installed: Int?
    private let marker = Data(UUID().uuidString.utf8)
    private var hasPayload = false

    init?(_ board: NSPasteboard) {
        self.board = board
        change = board.changeCount
        saved = []
        for item in board.pasteboardItems ?? [] {
            guard Set(item.types).isSubset(of: Self.ordinary), let text = item.string(forType: .string),
                  Self.ordinaryText(text) else { wipe(); return nil }
            var data: [NSPasteboard.PasteboardType: NSMutableData] = [:]
            for type in item.types {
                guard let value = item.data(forType: type), value.count <= 64 * 1024 else {
                    saved.append(data); wipe(); return nil
                }
                data[type] = NSMutableData(data: value)
            }
            saved.append(data)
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
        installed = board.prepareForNewContents(with: .currentHostOnly)
        guard ownsClipboard, board.writeObjects([item]) else { return false }
        installed = board.changeCount
        hasPayload = true
        return ownsClipboard
    }

    var ownsClipboard: Bool {
        guard let installed, installed == board.changeCount else { return false }
        if !hasPayload { return true }
        return board.pasteboardItems?.first?.data(forType: Self.transient) == marker && board.changeCount == installed
    }

    func restore() {
        defer { wipe() }
        guard ownsClipboard else { return }
        let items = saved.map { types in
            let item = NSPasteboardItem()
            for (type, bytes) in types { item.setData(bytes as Data, forType: type) }
            return item
        }
        guard ownsClipboard else { return }
        board.prepareForNewContents(with: .currentHostOnly)
        if !items.isEmpty { board.writeObjects(items) }
    }

    private func wipe() {
        for types in saved {
            for bytes in types.values { bytes.resetBytes(in: NSRange(location: 0, length: bytes.length)) }
        }
        saved.removeAll()
    }
}
