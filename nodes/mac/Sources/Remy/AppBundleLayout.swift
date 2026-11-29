import Foundation

enum AppBundleLayout {
    static let current = root(containing: Bundle.main.executableURL)

    static func root(containing executable: URL?) -> URL? {
        guard let bin = executable?.standardizedFileURL.deletingLastPathComponent(),
              bin.lastPathComponent.caseInsensitiveCompare("MacOS") == .orderedSame else { return nil }
        let contents = bin.deletingLastPathComponent()
        guard contents.lastPathComponent.caseInsensitiveCompare("Contents") == .orderedSame else { return nil }
        return contents.deletingLastPathComponent().resolvingSymlinksInPath()
    }
}
