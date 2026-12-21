import SwiftUI
import WebKit

@MainActor
final class AppSurface {
    enum Page {
        case waiting(String)
        case setup(Onboarding)
        case home
    }

    var page: Page = .waiting("Opening Remy…")
    let joins = DeviceJoins()
    let confirmations = RemoteConfirmations()
    let resumes = ResumeOffers()

    init() {
        joins.presents = false
        confirmations.presents = false
        resumes.presents = false
    }

    func disconnected() {
        joins.disconnected(clearPending: true)
        confirmations.disconnected()
        resumes.disconnected()
    }

    func installMenus(settings: NSMenuItem, updates: NSMenuItem?, reopen: NSMenuItem) {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let item = NSMenuItem()
            let menu = NSMenu(title: title)
            item.submenu = menu
            bar.addItem(item)
            return menu
        }
        let app = submenu("Remy")
        app.addItem(withTitle: "About Remy", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        if let updates { app.addItem(updates) }
        app.addItem(.separator())
        app.addItem(settings)
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Remy", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
            .keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit Remy", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = submenu("File")
        file.addItem(reopen)
        file.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = submenu("Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let window = submenu("Window")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        NSApp.windowsMenu = window
        NSApp.mainMenu = bar
    }

    func host(webView: WKWebView?) -> NSView {
        let host = NSHostingView(rootView: Content(surface: self, page: page, webView: webView))
        host.sizingOptions = []
        return host
    }

    private struct Content: View {
        let surface: AppSurface
        let page: Page
        let webView: WKWebView?

        var body: some View {
            Group {
                if surface.joins.current != nil {
                    JoinPrompt(joins: surface.joins)
                } else if surface.confirmations.current != nil || surface.confirmations.notice != nil {
                    RemoteConfirmPrompt(confirmations: surface.confirmations)
                } else if surface.resumes.current != nil || surface.resumes.note != nil {
                    ScrollView { ResumePrompt(offers: surface.resumes) }
                } else {
                    switch page {
                    case .waiting(let message): ProgressView(message)
                    case .setup(let model): OnboardingView(model: model)
                    case .home:
                        if let webView { WebContent(webView: webView).ignoresSafeArea() }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private struct WebContent: NSViewRepresentable {
        let webView: WKWebView
        func makeNSView(context: Context) -> WKWebView { webView }
        func updateNSView(_ view: WKWebView, context: Context) {}
    }
}
