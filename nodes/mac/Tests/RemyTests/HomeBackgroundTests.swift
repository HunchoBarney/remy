import AppKit
import Foundation
import Testing
@testable import Remy

@MainActor struct HomeBackgroundTests {
    @Test(arguments: [(NSAppearance.Name.aqua, "html { background: "), (.darkAqua, "html.dark { background: ")])
    func theWindowIsThePagesColourBeforeThePageIsThere(name: NSAppearance.Name, rule: String) throws {
        let page = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appending(path: "../../Home/index.html").standardized, encoding: .utf8)
        let hex = try #require(page.components(separatedBy: rule).dropFirst().first?.prefix(7))
        var drawn: String?
        try #require(NSAppearance(named: name)).performAsCurrentDrawingAppearance {
            guard let colour = HomeWindow.pageBackground.usingColorSpace(.sRGB) else { return }
            drawn = "#" + [colour.redComponent, colour.greenComponent, colour.blueComponent]
                .map { String(format: "%02x", Int(($0 * 255).rounded())) }.joined()
        }
        #expect(drawn == String(hex))
    }
}
