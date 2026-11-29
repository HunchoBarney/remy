import SwiftUI

/// A device drawn as itself, as on the Mac's Devices tab: a laptop on its
/// base, a monitor on its stand, a phone, a TV on its feet. While Remy works
/// there, its screen shows the agent's frame and cursor.
struct DeviceArt: View {
    let kind: String
    var working = false
    var online = true

    var body: some View {
        Canvas { context, size in
            let u = size.width / 100
            func rect(_ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) -> CGRect {
                CGRect(x: x0 * u, y: y0 * u, width: (x1 - x0) * u, height: (y1 - y0) * u)
            }
            let body = GraphicsContext.Shading.color(.ink.opacity(online ? 0.9 : 0.45))
            let glass = GraphicsContext.Shading.color(online ? .well : .ink.opacity(0.18))
            var screen: CGRect
            switch kind {
            case "iphone", "ios":
                let phone = Path(roundedRect: rect(34, 2, 66, 70), cornerRadius: 8 * u)
                context.fill(phone, with: body)
                screen = rect(36.5, 4.5, 63.5, 67.5)
                context.fill(Path(roundedRect: screen, cornerRadius: 6 * u), with: glass)
                context.fill(Path(roundedRect: rect(45, 7, 55, 9.5), cornerRadius: 1.25 * u), with: body)
            case "tv":
                context.fill(Path(roundedRect: rect(4, 6, 96, 58), cornerRadius: 2.5 * u), with: body)
                screen = rect(6.5, 8.5, 93.5, 55.5)
                context.fill(Path(roundedRect: screen, cornerRadius: 1.5 * u), with: glass)
                context.fill(Path(roundedRect: rect(16, 58, 22, 64), cornerRadius: 1 * u), with: body)
                context.fill(Path(roundedRect: rect(78, 58, 84, 64), cornerRadius: 1 * u), with: body)
            case "pc", "windows":
                context.fill(Path(roundedRect: rect(8, 4, 92, 56), cornerRadius: 3 * u), with: body)
                screen = rect(10.5, 6.5, 89.5, 53.5)
                context.fill(Path(roundedRect: screen, cornerRadius: 1.5 * u), with: glass)
                context.fill(Path(rect(46, 56, 54, 64)), with: body)
                context.fill(Path(roundedRect: rect(32, 63, 68, 67), cornerRadius: 1.5 * u), with: body)
            default:
                context.fill(Path(roundedRect: rect(14, 6, 86, 58), cornerRadius: 4 * u), with: body)
                screen = rect(16.5, 8.5, 83.5, 55.5)
                context.fill(Path(roundedRect: screen, cornerRadius: 2 * u), with: glass)
                context.fill(Path(roundedRect: rect(4, 58, 96, 64), cornerRadius: 2.5 * u), with: body)
                context.fill(Path(roundedRect: rect(42, 58, 58, 60), cornerRadius: 1 * u), with: .color(.page.opacity(0.35)))
            }
            guard working else { return }
            let frame = screen.insetBy(dx: 3 * u, dy: 3 * u)
            context.stroke(Path(roundedRect: frame, cornerRadius: 2 * u), with: .color(.coral), lineWidth: 1.4 * u)
            var cursor = Path()
            let tip = CGPoint(x: frame.midX + 4 * u, y: frame.midY - 3 * u)
            cursor.move(to: tip)
            cursor.addLine(to: CGPoint(x: tip.x + 7 * u, y: tip.y + 3 * u))
            cursor.addLine(to: CGPoint(x: tip.x + 3 * u, y: tip.y + 4 * u))
            cursor.addLine(to: CGPoint(x: tip.x + 2 * u, y: tip.y + 8 * u))
            cursor.closeSubpath()
            context.fill(cursor, with: .color(.remyBlue))
        }
        .aspectRatio(100 / 72, contentMode: .fit)
        .accessibilityHidden(true)
    }
}
