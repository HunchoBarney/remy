import SwiftUI
import UIKit

/// Home's tokens (nodes/mac/Home/src/index.css), light and dark, so the
/// phone reads as the same product as the Mac Home and the website.
private func rgb(_ hex: UInt32, _ alpha: CGFloat = 1) -> UIColor {
    UIColor(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
}

private func token(_ light: UIColor, _ dark: UIColor) -> Color {
    Color(UIColor { $0.userInterfaceStyle == .dark ? dark : light })
}

extension ShapeStyle where Self == Color {
    static var coral: Color { Color(rgb(0xE85262)) }
    static var lime: Color { Color(rgb(0xB8DC36)) }
    static var remyBlue: Color { Color(rgb(0x507EEC)) }
    static var remyPink: Color { Color(rgb(0xF784AA)) }
    static var ink: Color { token(rgb(0x1B1E26), rgb(0xF5F5F7)) }
    static var muted: Color { token(rgb(0x6E6E76), rgb(0x9A9AA3)) }
    static var faint: Color { token(rgb(0xA1A1A8), rgb(0x6A6A72)) }
    static var page: Color { token(rgb(0xFFFFFF), rgb(0x1D1E22)) }
    static var card: Color { token(rgb(0xFFFFFF), rgb(0x25262B)) }
    static var well: Color { token(rgb(0xF2F2F4), rgb(0x2C2D32)) }
    static var hairline: Color { token(rgb(0x1B1E26, 0.08), rgb(0xFFFFFF, 0.08)) }
    static var destructive: Color { token(rgb(0xD93A4A), rgb(0xFF6B78)) }
    /// The Mac sidebar's material and its active pill (--sidebar, --sidebar-accent).
    static var sidebar: Color { token(rgb(0xF4F4F6), rgb(0x232428)) }
    static var sidebarAccent: Color { token(rgb(0x1B1E26, 0.07), rgb(0xFFFFFF, 0.08)) }
}

extension Font {
    /// Open Runde, the website's and Home's face, scaled with Dynamic Type.
    static func runde(_ size: CGFloat, _ weight: Font.Weight = .regular, relativeTo style: Font.TextStyle = .body) -> Font {
        let name = switch weight {
        case .medium: "OpenRunde-Medium"
        case .semibold: "OpenRunde-Semibold"
        case .bold, .heavy, .black: "OpenRunde-Bold"
        default: "OpenRunde-Regular"
        }
        return .custom(name, size: size, relativeTo: style)
    }
}

extension Color {
    /// A calendar's colour as the brain sends it (#RRGGBB), or Home's blue.
    init(hex: String?) {
        guard let hex, hex.hasPrefix("#"), let value = UInt32(hex.dropFirst(), radix: 16) else {
            self = .remyBlue
            return
        }
        self = Color(rgb(value))
    }
}

extension View {
    /// Home's card: the card colour, a hairline, and the faintest lift.
    func homeCard(radius: CGFloat = 12) -> some View {
        background(.card, in: .rect(cornerRadius: radius))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(.hairline))
            .shadow(color: .black.opacity(0.05), radius: 8, y: 3)
    }

    /// A section's title, as Home sets it: muted, with an optional control at the right.
    func sectionTitle() -> some View {
        font(.subheadline.weight(.medium)).foregroundStyle(.muted)
    }
}

/// The website's raised button (.btn-raised): near-black with a top
/// highlight, white in dark mode. Primary actions only: Send, Join.
struct RaisedButtonStyle: ButtonStyle {
    var wide = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let dark = scheme == .dark
        configuration.label
            .font(wide ? .runde(17, .semibold) : .runde(15, .semibold, relativeTo: .subheadline))
            .foregroundStyle(dark ? Color(rgb(0x141416)) : .white)
            .padding(.horizontal, 16)
            .frame(maxWidth: wide ? .infinity : nil, minHeight: wide ? 50 : 34)
            .background(LinearGradient(stops: dark
                                       ? [.init(color: .white, location: 0), .init(color: Color(rgb(0xDCDCE2)), location: 0.7)]
                                       : [.init(color: Color(rgb(0x3A3A40)), location: 0), .init(color: Color(rgb(0x141416)), location: 0.6)],
                                       startPoint: .top, endPoint: .bottom), in: .capsule)
            .overlay(Capsule().strokeBorder(LinearGradient(colors: [.white.opacity(dark ? 0.9 : 0.22), .clear], startPoint: .top, endPoint: .center),
                                            lineWidth: 1))
            .overlay(Capsule().strokeBorder(dark ? Color.black.opacity(0.6) : Color(rgb(0x0B0B0C)), lineWidth: 0.5))
            .shadow(color: dark ? .black.opacity(0.6) : Color(rgb(0x141428, 0.35)), radius: 7, y: 4)
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}

/// The website's white pill (.btn-pill), for second actions.
struct PillButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme

    func makeBody(configuration: Configuration) -> some View {
        let dark = scheme == .dark
        configuration.label
            .font(.runde(15, .medium, relativeTo: .subheadline))
            .foregroundStyle(.ink)
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .background(dark ? Color.white.opacity(0.08) : .white, in: .capsule)
            .overlay(Capsule().strokeBorder(dark ? Color.white.opacity(0.1) : Color(rgb(0xECEEF2))))
            .shadow(color: dark ? .black.opacity(0.5) : Color(rgb(0x1E3250, 0.18)), radius: 8, y: 4)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}

/// Words only: Not now, Stop.
struct QuietButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.runde(15, .medium, relativeTo: .subheadline))
            .foregroundStyle(.ink)
            .padding(.horizontal, 8)
            .frame(minHeight: 34)
            .contentShape(.rect)
            .opacity(configuration.isPressed ? 0.5 : 1)
    }
}

/// Home's row action: raised when it's the screen's one primary, frost
/// (.btn-frost) when something else on screen holds the raised button.
struct ActionStyle: ButtonStyle {
    var raised = true
    @Environment(\.colorScheme) private var scheme

    func makeBody(configuration: Configuration) -> some View {
        if raised {
            RaisedButtonStyle().makeBody(configuration: configuration)
        } else {
            let dark = scheme == .dark
            configuration.label
                .font(.runde(15, .semibold, relativeTo: .subheadline))
                .foregroundStyle(.ink)
                .padding(.horizontal, 14)
                .frame(minHeight: 34)
                .background(.ultraThinMaterial, in: .capsule)
                .background(Color.white.opacity(dark ? 0.08 : 0.5), in: .capsule)
                .overlay(Capsule().strokeBorder(dark ? Color.white.opacity(0.11) : Color(rgb(0x0F141E, 0.09))))
                .scaleEffect(configuration.isPressed ? 0.97 : 1)
                .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
        }
    }
}

/// Feedback on the press itself, before the finger lifts.
struct PressScale: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(configuration.isPressed ? 0.7 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// An app's name from its slug.
func appName(_ slug: String) -> String {
    let names = ["gmail": "Gmail", "slack": "Slack", "googlecalendar": "Google Calendar", "outlook": "Outlook", "github": "GitHub",
                 "linear": "Linear", "notion": "Notion", "imessage": "Messages", "whatsapp": "WhatsApp", "figma": "Figma", "vercel": "Vercel"]
    return names[slug] ?? slug.capitalized
}
