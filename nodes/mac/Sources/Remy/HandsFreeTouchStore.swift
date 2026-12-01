import Foundation

struct HandsFreeDailySummary: Codable, Equatable {
    let day: String
    var sessionMinutes = 0.0
    var touches = 0
    var touchesPer30Minutes = 0.0
    var unknownOrigin = 0

    mutating func add(seconds: TimeInterval, touches count: Int, unknown: Int) {
        sessionMinutes += seconds / 60
        touches += count
        unknownOrigin += unknown
        touchesPer30Minutes = sessionMinutes > 0 ? Double(touches) * 30 / sessionMinutes : 0
    }
}

final class HandsFreeTouchStore: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.karanvirkang.remy.hands-free-log", qos: .utility)
    private let folder: URL
    private let calendar: Calendar
    private var pending: [String: Counts] = [:]
    private var lastPruned: String?

    private struct Counts {
        var touches = 0
        var unknown = 0
        var seconds: TimeInterval = 0
    }

    init(folder: URL = RequestLog.folder.appending(path: "HandsFree", directoryHint: .isDirectory),
         timeZone: TimeZone = .current) {
        self.folder = folder
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        self.calendar = calendar
    }

    func record(_ touch: HandsFreeTouch) {
        queue.async {
            let day = self.day(touch.at)
            let file = self.folder.appending(path: "touches-\(day).jsonl")
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .millisecondsSince1970
            guard var data = try? encoder.encode(touch), self.prepare() else { return }
            data.append(0x0A)
            do {
                if FileManager.default.fileExists(atPath: file.path) {
                    let handle = try FileHandle(forWritingTo: file)
                    defer { try? handle.close() }
                    try handle.seekToEnd()
                    try handle.write(contentsOf: data)
                } else {
                    try data.write(to: file, options: [.atomic])
                }
                self.pending[day, default: Counts()].touches += 1
            } catch {}
        }
    }

    func unknown(at date: Date) {
        queue.async { self.pending[self.day(date), default: Counts()].unknown += 1 }
    }

    func checkpoint(ending end: Date, seconds: TimeInterval) {
        queue.async {
            var start = end.addingTimeInterval(-seconds)
            while start < end {
                guard let boundary = self.calendar.dateInterval(of: .day, for: start)?.end else { break }
                let next = min(boundary, end)
                self.pending[self.day(start), default: Counts()].seconds += next.timeIntervalSince(start)
                start = next
            }
            self.writeSummaries()
            self.prune(at: end)
        }
    }

    func drain() { queue.sync { writeSummaries() } }

    func pruneOldFiles(at date: Date = Date()) {
        queue.async { self.prune(at: date) }
    }

    private func day(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private func prepare() -> Bool {
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                     attributes: [.posixPermissions: 0o700])
            return true
        } catch { return false }
    }

    private func writeSummaries() {
        guard !pending.isEmpty, prepare() else { return }
        for (day, add) in pending {
            let file = folder.appending(path: "summary-\(day).json")
            let data = try? Data(contentsOf: file)
            var summary = data.flatMap { try? JSONDecoder().decode(HandsFreeDailySummary.self, from: $0) } ?? HandsFreeDailySummary(day: day)
            summary.add(seconds: add.seconds, touches: add.touches, unknown: add.unknown)
            do {
                try JSONEncoder().encode(summary).write(to: file, options: [.atomic])
                pending.removeValue(forKey: day)
            } catch {}
        }
    }

    private func prune(at now: Date) {
        let today = day(now)
        guard today != lastPruned, let oldest = calendar.date(byAdding: .day, value: -29, to: now),
              let entries = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) else { return }
        lastPruned = today
        let cutoff = day(oldest)
        for file in entries {
            let name = file.lastPathComponent
            guard name.wholeMatch(of: #/(?:touches-\d{4}-\d{2}-\d{2}\.jsonl|summary-\d{4}-\d{2}-\d{2}\.json)/#) != nil,
                  String(name.dropFirst(8).prefix(10)) < cutoff else { continue }
            try? FileManager.default.removeItem(at: file)
        }
    }
}
