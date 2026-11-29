import AppKit
import SwiftUI

@MainActor
public enum RemyMenuIcon {
    public static func make() -> NSImage {
        let paths = MarkGeometry.restingArms + [EyesShape(pose: .rest).path(in: CGRect(x: 0, y: 0, width: 100, height: 100)).cgPath]
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState()
            defer { context.restoreGState() }
            context.translateBy(x: rect.minX, y: rect.minY)
            context.scaleBy(x: rect.width / 100, y: rect.height / 100)
            context.setFillColor(gray: 0, alpha: 1)
            for path in paths {
                context.addPath(path)
                context.fillPath()
            }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Remy"
        return image
    }
}
