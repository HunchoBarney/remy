import AppKit

/// Which app a spoken name means, among the open apps or the installed ones.
/// Speech spells names loosely ("Cappie", "Kappy", "Cappy AI" for Capy), so
/// a name matches whole words, then as it sounds; a part of a word ("code"
/// in Xcode) or two candidates are answered with the names to ask about.
enum AppNames {
    enum Match: Equatable { case one(String), ask([String]), none }

    /// A name that is exactly one of `others` (an app on the Mac that isn't a
    /// candidate, like Safari while only Safari Technology Preview is open)
    /// never stands in for a longer or like-sounding name: it is asked about.
    static func match(_ asked: String, among names: [String], besides others: [String] = []) -> Match {
        let names = Array(Set(names)).sorted()
        let wanted = asked.lowercased().trimmingCharacters(in: .whitespaces)
        let exact = names.filter { $0.lowercased() == wanted }
        if !exact.isEmpty { return exact.count == 1 ? .one(exact[0]) : .ask(exact) }
        let another = others.contains { $0.lowercased() == wanted }
        let words = wanted.split(separator: " ")
        let byWord = another ? [] : names.filter { name in
            let parts = name.lowercased().split(separator: " ")
            return parts.count > words.count && (0...(parts.count - words.count)).contains { Array(parts[$0..<$0 + words.count]) == words }
        }
        if !byWord.isEmpty { return byWord.count == 1 ? .one(byWord[0]) : .ask(byWord) }
        let heard = spoken(wanted)
        let alike = another ? [] : names.filter { spoken($0).count >= 3 && spoken($0) == heard }
        if !alike.isEmpty { return alike.count == 1 ? .one(alike[0]) : .ask(alike) }
        let near = names.filter { $0.localizedCaseInsensitiveContains(wanted) || (heard.count >= 3 && spoken($0).contains(heard)) }
        return near.isEmpty ? .none : .ask(near)
    }

    /// The apps with a Dock icon, without Remy.
    static var running: [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter {
            $0.activationPolicy == .regular && $0.processIdentifier != ProcessInfo.processInfo.processIdentifier
        }
    }

    private static var folders: [String] {
        ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications"]
    }

    /// The names of the apps in the usual Applications folders.
    static var installed: [String] {
        folders.flatMap { folder in
            ((try? FileManager.default.contentsOfDirectory(atPath: folder)) ?? []).filter { $0.hasSuffix(".app") }.map { String($0.dropLast(4)) }
        }
    }

    /// The bundle id of the app a resolved name means: the open app with exactly that name, else the installed one.
    static func bundleID(named name: String) -> String? {
        if let id = running.first(where: { $0.localizedName?.caseInsensitiveCompare(name) == .orderedSame })?.bundleIdentifier { return id }
        return folders.lazy.compactMap { Bundle(url: URL(fileURLWithPath: $0).appending(path: name + ".app"))?.bundleIdentifier }.first
    }

    /// Letters and digits only, without a trailing "app", "AI" or "browser" word, k as
    /// c, each doubled letter once, and a final "ie" or "ey" as "y".
    static func spoken(_ name: String) -> String {
        var words = name.lowercased().split { !$0.isLetter && !$0.isNumber }
        while words.count > 1, let last = words.last, ["app", "ai", "browser"].contains(last) { words.removeLast() }
        let single = words.joined().replacingOccurrences(of: "k", with: "c").reduce(into: "") { if $0.last != $1 { $0.append($1) } }
        return ["ie", "ey"].contains(where: single.hasSuffix) ? single.dropLast(2) + "y" : single
    }
}
