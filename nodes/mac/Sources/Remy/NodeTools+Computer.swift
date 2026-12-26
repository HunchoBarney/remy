import AppKit
import ApplicationServices
import CoreServices
import Foundation

extension NodeTools {
    /// The long edge of the screenshots the brain sees: small enough to keep a
    /// GPT-6.2 call near a few cents, sharp enough to read a page.
    private static let screenshotEdge = 1280

    /// The working app's top window, else the topmost ordinary window on
    /// screen that isn't Remy's own.
    static func taskWindow(preferring pid: Int32?) -> (pid: Int32, windowID: Int, frame: CGRect)? {
        let own = ProcessInfo.processInfo.processIdentifier
        let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? [])
            .compactMap { window -> (pid: Int32, windowID: Int, frame: CGRect)? in
                guard (window[kCGWindowLayer] as? Int) == 0, let owner = window[kCGWindowOwnerPID] as? Int32, owner != own,
                      let id = window[kCGWindowNumber] as? Int, (window[kCGWindowAlpha] as? Double ?? 1) > 0,
                      let bounds = window[kCGWindowBounds] as? NSDictionary,
                      let frame = CGRect(dictionaryRepresentation: bounds), frame.width > 50, frame.height > 50 else { return nil }
                return (owner, id, frame)
            }
        return windows.first { $0.pid == pid } ?? windows.first
    }

    func computer(_ action: JSONValue, approval: String?) async throws -> NodeResult {
        let kind = action["type"]?.string ?? ""
        let x = action["x"]?.double ?? 0, y = action["y"]?.double ?? 0
        if kind == "screenshot" {
            guard CGPreflightScreenCaptureAccess() else {
                return .failed("Remy can't see the screen without Screen Recording. Use the accessibility tools instead.")
            }
            guard let front = Self.taskWindow(preferring: workingPID) else { return .failed("No window is open on screen.") }
            if Self.isPasswordManager([front.pid]) { return .failed(Self.passwordManagerRefusal) }
            try claim(front.pid)
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-window-\(UUID().uuidString).png")
            defer { try? FileManager.default.removeItem(at: file) }
            _ = try await cua().callResult("get_window_state", arguments: [
                "pid": .number(Double(front.pid)), "window_id": .number(Double(front.windowID)),
                "include_accessibility_tree": .bool(false), "max_image_dimension": .number(Double(Self.screenshotEdge)),
                "screenshot_out_file": .string(file.path), "session": .string(session)])
            let png = try Data(contentsOf: file)
            guard let source = CGImageSourceCreateWithData(png as CFData, nil),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int, width > 0 else {
                return .failed("cua-driver returned no screenshot.")
            }
            shot = Shot(pid: front.pid, windowID: front.windowID, frame: front.frame, width: Double(width))
            workingPID = front.pid
            return NodeResult(image: png.base64EncodedString())
        }
        if kind == "wait" {
            try await Task.sleep(for: .seconds(1))
            return NodeResult(text: "waited")
        }
        if MissionControl.isOpen {
            if kind == "keypress", (action["keys"]?.array ?? []).compactMap(\.string).map(Self.keyName) == ["escape"] {
                return await MissionControl.closeReport()
            }
            if ["click", "double_click", "type", "keypress", "scroll", "drag"].contains(kind), !(await MissionControl.close()) {
                return .failed("Mission Control is open over the screen and didn't close, so I didn't act.")
            }
        }
        guard let shot else { return .failed("Take a screenshot first: actions go to the window it shows.") }
        let window: [String: JSONValue] = [
            "pid": .number(Double(shot.pid)), "window_id": .number(Double(shot.windowID)), "session": .string(session)]
        switch kind {
        case "click", "double_click":
            let hit = hitElement(atPixel: x, y)
            let label = hit.flatMap(Self.pressLabel)
            let tool = kind == "double_click" ? "double_click" : "click"
            if let stop = await check(tool, ["window_id": .number(Double(shot.windowID)), "button": action["button"] ?? .string("left"), "x": .number(x), "y": .number(y)],
                                label: label, pid: shot.pid, approval: approval, near: { hit.flatMap(Self.nearby) }, pressed: hit) { return stop }
            var args = window.merging(["x": .number(x), "y": .number(y)]) { $1 }
            if kind == "double_click" { args["count"] = .number(2) }
            if let button = action["button"]?.string, button == "right" || button == "middle" { args["button"] = .string(button) }
            return try await cuaCall("click", args)
        case "type":
            let text = action["text"]?.string ?? ""
            if focusedIsSecure(in: shot.pid) { return .failed("Refused: I never type passwords.") }
            if let stop = await check("type_text", ["text": .string(text), "window_id": .number(Double(shot.windowID))], label: focusedLabel(in: shot.pid),
                                pid: shot.pid, approval: approval) { return stop }
            for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
                if index > 0 { _ = try await cuaCall("press_key", window.merging(["key": .string("return")]) { $1 }) }
                if !line.isEmpty { _ = try await cuaCall("type_text", window.merging(["text": .string(String(line))]) { $1 }) }
            }
            return NodeResult(text: "Typed \(text.count) characters.")
        case "keypress":
            let keys = (action["keys"]?.array ?? []).compactMap(\.string).map(Self.keyName)
            if let stop = await check(keys.count > 1 ? "hotkey" : "press_key", ["keys": .array(keys.map { .string($0) }), "window_id": .number(Double(shot.windowID))],
                                label: focusedLabel(in: shot.pid), pid: shot.pid, approval: approval) { return stop }
            let modifierNames: Set<String> = ["cmd", "shift", "option", "ctrl", "fn"]
            guard let key = keys.last(where: { !modifierNames.contains($0) }) else { return .failed("No key to press.") }
            let modifiers = keys.filter(modifierNames.contains)
            return try await cuaCall("press_key", window.merging([
                "key": .string(key), "modifiers": .array(modifiers.map { .string($0) })]) { $1 })
        case "scroll":
            let dy = action["scroll_y"]?.double ?? 0, dx = action["scroll_x"]?.double ?? 0
            let direction = abs(dy) >= abs(dx) ? (dy > 0 ? "down" : "up") : (dx > 0 ? "right" : "left")
            let notches = max(1, min(25, Int((max(abs(dx), abs(dy)) / 100).rounded(.up))))
            return try await cuaCall("scroll", window.merging([
                "x": .number(x), "y": .number(y), "direction": .string(direction), "amount": .number(Double(notches))]) { $1 })
        case "move":
            return try await cuaCall("move_cursor", [
                "x": .number(x), "y": .number(y), "session": .string(session),
                "target": .object(["kind": .string("window"), "pid": .number(Double(shot.pid)), "window_id": .number(Double(shot.windowID))])])
        case "drag":
            let path = (action["path"]?.array ?? []).compactMap { point -> (Double, Double)? in
                if let x = point["x"]?.double, let y = point["y"]?.double { return (x, y) }
                if let pair = point.array, pair.count == 2, let x = pair[0].double, let y = pair[1].double { return (x, y) }
                return nil
            }
            guard let from = path.first, let to = path.last, path.count >= 2 else { return .failed("A drag needs two points.") }
            let points: [String: JSONValue] = ["from_x": .number(from.0), "from_y": .number(from.1), "to_x": .number(to.0), "to_y": .number(to.1)]
            let drop = hitElement(atPixel: to.0, to.1)
            if let stop = await check("drag", points.merging(["window_id": .number(Double(shot.windowID))]) { $1 }, label: drop.flatMap(Self.pressLabel), pid: shot.pid,
                                approval: approval, near: { drop.flatMap(Self.nearby) }, pressed: hitElement(atPixel: from.0, from.1)) { return stop }
            return try await cuaCall("drag", window.merging(points) { $1 })
        default:
            return .failed("Unknown computer action \(kind).")
        }
    }

    // MARK: scrolling and navigation, as a person does it

    /// Wheel notches for one screen and for a bit. Measured: 8 notches moved
    /// a TextEdit window 12 lines.
    private static let screenNotches = 10, bitNotches = 3

    /// Where a scroll goes: the window, the wheel point in its capture's
    /// pixels, and the scroll area under that point when accessibility shows one.
    struct ScrollTarget { var args: [String: JSONValue]; var area: Panes.Area?; var pid: Int32; var frame: CGRect }

    /// The working window and the pane to scroll in it, in the pixels of a
    /// fresh capture, which also grounds the window-local scroll point. With
    /// no pane named, the largest scroll area; the window's centre when
    /// accessibility shows none.
    func scrollTarget(pane: String? = nil) async throws -> ScrollTarget? {
        guard let window = Self.taskWindow(preferring: workingPID) else { return nil }
        try claim(window.pid)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("remy-scroll-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }
        let connection = try await cua()
        try Task.checkCancellation()
        _ = try await connection.callResult("get_window_state", arguments: [
            "pid": .number(Double(window.pid)), "window_id": .number(Double(window.windowID)),
            "include_accessibility_tree": .bool(false), "max_image_dimension": .number(Double(Self.screenshotEdge)),
            "screenshot_out_file": .string(file.path), "session": .string(session)])
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
        workingPID = window.pid
        let area = Panes.area(pid: window.pid, window: window.frame, pane: pane)
        let scale = Double(width) / window.frame.width
        let x = area.map { ($0.frame.midX - window.frame.minX) * scale } ?? Double(width / 2)
        let y = area.map { ($0.frame.midY - window.frame.minY) * scale } ?? Double(height / 2)
        return ScrollTarget(args: ["pid": .number(Double(window.pid)), "window_id": .number(Double(window.windowID)),
                                   "x": .number(x.rounded()), "y": .number(y.rounded()), "session": .string(session)],
                            area: area, pid: window.pid, frame: window.frame)
    }

    /// One scroll of the working window in the background: verify movement for a bit or a screen, or the requested edge.
    func scrollPage(_ direction: String, amount: String, pane: String? = nil) async throws -> NodeResult {
        guard let target = try await scrollTarget(pane: pane) else { return .failed("There's no window to scroll.") }
        let toEdge = amount == "top" || amount == "bottom"
        let down = toEdge ? amount == "bottom" : direction != "up"
        let page = { Panes.window(pid: target.pid, frame: target.frame).flatMap { window in Self.webArea(in: window) { $0 } } }
        var probe = target.area?.element ?? page()
        if probe == nil, let app = NSRunningApplication(processIdentifier: target.pid), Self.exposeWebContent(of: app) {
            try await Task.sleep(for: .milliseconds(250))
            probe = page()
        }
        let app = NSRunningApplication(processIdentifier: target.pid)?.localizedName ?? "the window"
        if toEdge {
            func observedArea() -> AXUIElement? {
                guard let id = target.args["window_id"]?.integer, let window = Self.axWindow(pid: target.pid, windowID: id) else { return nil }
                let anchor = pane == nil ? focused(in: target.pid) : target.area?.element
                return Panes.focusedArea(from: anchor, parent: Self.parent(of:),
                                         role: { Self.attribute($0, kAXRoleAttribute) }, isTargetWindow: { CFEqual($0, window) })
            }
            let area = observedArea()
            let before = area.flatMap(Panes.verticalPosition(of:))
            if pane == nil {
                guard let pid = target.args["pid"], let window = target.args["window_id"] else { return .failed("There's no window to scroll.") }
                _ = try await cuaCall("press_key", ["pid": pid, "window_id": window,
                                                    "key": .string(amount == "top" ? "home" : "end"), "session": .string(session)])
            } else {
                for _ in 0..<4 {
                    _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"), "amount": .number(50)]) { $1 })
                }
            }
            return await DoneCheck.scrollToEdge(before: before, down: down, app: app, samePane: {
                guard let area, let current = observedArea() else { return false }
                return CFEqual(area, current)
            }) { area.flatMap(Panes.verticalPosition(of:)) }
        }
        let position = { probe.map(Panes.position(of:)) ?? "" }
        let before = position()
        let notches = amount == "bit" ? Self.bitNotches : Self.screenNotches
        _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"), "amount": .number(Double(notches))]) { $1 })
        var after = position()
        if DoneCheck.scroll(before: before, after: after, down: down) == .still {
            _ = await DoneCheck.settles(within: .milliseconds(600)) {
                after = position()
                return DoneCheck.scroll(before: before, after: after, down: down) != .still
            }
        }
        let edge = down ? "bottom" : "top"
        switch DoneCheck.scroll(before: before, after: after, down: down) {
        case .moved: return NodeResult(text: "Scrolled \(down ? "down" : "up").")
        case .atEdge: return NodeResult(text: "\(app) is already at the \(edge).")
        case .still: return .unsure("\(app) didn't move, so it may already be at the \(edge).")
        case .unread: return .unsure("I scrolled \(down ? "down" : "up"), but couldn't read \(app) to confirm it moved.")
        }
    }

    /// Scrolls a pane a screen at a time until something showing in it says
    /// `text`, reading accessibility after each scroll (no screenshots),
    /// and stops at the pane's end.
    func scrollUntil(_ text: String, direction: String, pane: String?) async throws -> NodeResult {
        guard !text.isEmpty else { return .failed("Say what to look for.") }
        guard let target = try await scrollTarget(pane: pane) else { return .failed("There's no window to scroll.") }
        guard let root = target.area?.element ?? Panes.window(pid: target.pid, frame: target.frame) else {
            return .failed("I can't read that window.")
        }
        let down = direction != "up"
        for scrolls in 0...30 {
            if let hit = Panes.find(text, under: root, visible: target.area?.frame ?? target.frame) {
                return NodeResult(text: "Found “\(hit.label.prefix(80))” after \(scrolls) scroll\(scrolls == 1 ? "" : "s").", didScroll: scrolls > 0)
            }
            let before = target.area.map { Panes.position(of: $0.element) }
            _ = try await cuaCall("scroll", target.args.merging(["direction": .string(down ? "down" : "up"),
                                                                 "amount": .number(Double(Self.screenNotches - 2))]) { $1 })
            try await Task.sleep(for: .milliseconds(250))
            if let before, let area = target.area, Panes.position(of: area.element) == before {
                return .failed("Reached the \(down ? "bottom" : "top") without finding “\(text)”.")
            }
        }
        return .failed("Scrolled 30 times without finding “\(text)”.")
    }

    func goBack() async -> NodeResult {
        guard let app = NSWorkspace.shared.frontmostApplication,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier else {
            return .unsure("I couldn't identify the foreground app for Back.")
        }
        return await BackCheck.inForegroundApp(bundle: app.bundleIdentifier) { await self.goBack(in: app) }
    }

    private func goBack(in app: NSRunningApplication) async -> NodeResult {
        let missing = NodeResult.unsure("I couldn't identify the same window for Back.")
        let pid = app.processIdentifier, session = self.session
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.12)
        func focusedWindow() -> (element: AXUIElement, id: Int)? {
            var raw: CFTypeRef?
            guard !self.finished, !Task.isCancelled, self.session == session, !app.isTerminated,
                  NSWorkspace.shared.frontmostApplication == app,
                  AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &raw) == .success,
                  let focused = axElement(raw),
                  let window = Self.focusedTypingWindow(pid: pid, frame: Panes.frame(of: focused)) else { return nil }
            return (focused, window.id)
        }
        guard let (pinned, windowID) = focusedWindow() else { return missing }
        func live() -> Bool {
            guard let current = focusedWindow() else { return false }
            return current.id == windowID && CFEqual(current.element, pinned)
        }
        Self.exposeWebContent(of: app)
        let name = app.localizedName ?? "the app"
        do {
            let initial = try Self.backView(in: pinned)
            guard initial.view != nil, live() else { return missing }
            let driver = try await cua()
            guard live() else { return missing }
            let outcome = try await BackCheck.goBack(
                initial: initial.view,
                read: {
                    guard live() else { throw RunEnded() }
                    let state = try Self.backView(in: pinned)
                    guard live(), let view = state.view else { throw BackCheck.TargetChanged() }
                    return view
                },
                press: {
                    guard live() else { throw RunEnded() }
                    _ = try await driver.callResult("press_key", arguments: [
                        "pid": .number(Double(pid)), "window_id": .number(Double(windowID)),
                        "key": .string("["), "modifiers": .array([.string("cmd")]), "session": .string(session)])
                },
                prepareButton: { before in
                    let fresh = try Self.backView(in: pinned)
                    guard fresh.view == before, let button = fresh.button, let original = initial.button,
                          CFEqual(button, original), live() else { return nil }
                    return { AXUIElementPerformAction(button, kAXPressAction as CFString) == .success }
                })
            return BackCheck.result(outcome, app: name)
        } catch {
            return BackCheck.result(.unreadable, app: name)
        }
    }

    /// The accessibility window of `windowID`: the one of its app's windows at the window's frame on screen.
    private static func axWindow(pid: Int32, windowID: Int) -> AXUIElement? {
        guard let id = CGWindowID(exactly: windowID),
              let row = (CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[CFString: Any]])?.first,
              row[kCGWindowOwnerPID] as? Int32 == pid, let bounds = row[kCGWindowBounds] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var windows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windows) == .success else { return nil }
        let matched = (windows as? [AXUIElement] ?? []).filter { window in
            Panes.frame(of: window).map {
                abs($0.minX - frame.minX) < 2 && abs($0.minY - frame.minY) < 2 && abs($0.width - frame.width) < 2 && abs($0.height - frame.height) < 2
            } == true
        }
        return matched.count == 1 ? matched[0] : nil
    }

    private struct BackTarget: Equatable {
        let window: AXUIElement
        let toolbar: AXUIElement?
        let tab: AXUIElement

        static func == (lhs: Self, rhs: Self) -> Bool {
            guard CFEqual(lhs.window, rhs.window), CFEqual(lhs.tab, rhs.tab) else { return false }
            switch (lhs.toolbar, rhs.toolbar) {
            case (nil, nil): return true
            case let (left?, right?): return CFEqual(left, right)
            default: return false
            }
        }
    }

    private static func backView(in window: AXUIElement) throws -> (view: BackCheck.View<BackTarget>?, button: AXUIElement?) {
        func selectedTab(_ group: AXUIElement) -> AXUIElement? {
            var selected: CFTypeRef?, tabs: CFTypeRef?
            guard AXUIElementCopyAttributeValue(group, kAXValueAttribute as CFString, &selected) == .success,
                  let selected = axElement(selected),
                  AXUIElementCopyAttributeValue(group, kAXTabsAttribute as CFString, &tabs) == .success,
                  let tabs = tabs as? [AXUIElement] else { return nil }
            let matching = tabs.filter { CFEqual($0, selected) }
            return matching.count == 1 ? matching[0] : nil
        }
        func tabContent(_ group: AXUIElement) -> AXUIElement? {
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(group, kAXContentsAttribute as CFString, &raw) == .success,
                  let contents = raw as? [AXUIElement], contents.count == 1 else { return nil }
            return contents[0]
        }
        let deadline = ContinuousClock.now + .milliseconds(150)
        var queue = [(window, BackCheck.Scope<AXUIElement>())]
        var index = 0
        var area: AXUIElement?, toolbar: AXUIElement?, back: AXUIElement?, forward: AXUIElement?
        var pageInTab = false
        var selection: (group: AXUIElement, tab: AXUIElement, content: AXUIElement?)?
        while index < queue.count {
            guard index < 500, ContinuousClock.now < deadline, !Task.isCancelled else { return (nil, nil) }
            let (element, scope) = queue[index]
            index += 1
            guard let role = attribute(element, kAXRoleAttribute) else { return (nil, nil) }
            if role == "AXWebArea" {
                guard area == nil else { return (nil, nil) }
                area = element
                pageInTab = scope.inTab
                continue
            }
            var content: AXUIElement?
            if role == kAXTabGroupRole {
                guard selection == nil, let tab = selectedTab(element) else { return (nil, nil) }
                content = tabContent(element)
                selection = (element, tab, content)
            }
            if let bar = scope.toolbar, role == kAXButtonRole {
                let label = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(element, $0) }.first { !$0.isEmpty }
                if BackCheck.isBackLabel(label) || BackCheck.isForwardLabel(label) {
                    guard toolbar.map({ CFEqual($0, bar) }) ?? true else { return (nil, nil) }
                    toolbar = bar
                    if BackCheck.isBackLabel(label) {
                        guard back == nil else { return (nil, nil) }
                        back = element
                    } else {
                        guard forward == nil else { return (nil, nil) }
                        forward = element
                    }
                }
            }
            if ["AXList", "AXOutline", "AXTable", "AXButton", "AXTextField", "AXTextArea", "AXStaticText", "AXImage"].contains(role) { continue }
            let container = role == kAXToolbarRole ? element : nil
            var raw: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &raw)
            if status == .attributeUnsupported || status == .noValue { continue }
            guard status == .success, let children = raw as? [AXUIElement] else { return (nil, nil) }
            queue += children.map { child in
                (child, scope.child(enteringTab: content.map { CFEqual(child, $0) } == true, under: container))
            }
        }
        func destination(_ item: AXUIElement?) -> BackCheck.Neighbor {
            var enabled: CFTypeRef?
            guard pageInTab, back != nil, forward != nil, let item,
                  AXUIElementCopyAttributeValue(item, kAXEnabledAttribute as CFString, &enabled) == .success else { return .unknown }
            return .init(enabled: enabled as? Bool, url: url(of: item)?.absoluteString)
        }
        let page = area == nil ? attribute(window, kAXDocumentAttribute) : area.flatMap(url(of:))?.absoluteString
        let target = selection.map { BackTarget(window: window, toolbar: toolbar, tab: $0.tab) }
        let view = BackCheck.View(target: target, title: attribute(window, kAXTitleAttribute), page: page,
                                  pageTitle: area.flatMap { attribute($0, kAXTitleAttribute) }, back: destination(back), forward: destination(forward))
        if let selection {
            if let content = selection.content, tabContent(selection.group).map({ CFEqual($0, content) }) != true {
                throw BackCheck.TargetChanged()
            }
            guard selectedTab(selection.group).map({ CFEqual($0, selection.tab) }) == true else {
                throw BackCheck.TargetChanged()
            }
        }
        return (view, view.predecessor == nil ? nil : back)
    }

    /// The computer tool's key names in cua-driver's vocabulary.
    static func keyName(_ key: String) -> String {
        switch key.lowercased() {
        case "enter": "return"
        case "esc": "escape"
        case "arrowup": "up"
        case "arrowdown": "down"
        case "arrowleft": "left"
        case "arrowright": "right"
        case "meta", "command", "super": "cmd"
        case "control": "ctrl"
        case "alt", "opt": "option"
        case "backspace": "delete"
        case "pgup": "pageup"
        case "pgdn": "pagedown"
        default: key.lowercased()
        }
    }

    // MARK: accessibility reads for the consent check

    /// What the control at a pixel says: the button, link or menu item it sits in, since a hit test often lands on the
    /// icon or text inside one.
    private func elementLabel(atPixel x: Double, _ y: Double) -> String? { hitElement(atPixel: x, y).flatMap(Self.pressLabel) }

    private func hitElement(atPixel x: Double, _ y: Double) -> AXUIElement? {
        guard let shot else { return nil }
        var element: AXUIElement?
        let scale = shot.frame.width / shot.width
        let point = (shot.frame.minX + x * scale, shot.frame.minY + y * scale)
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(shot.pid), Float(point.0), Float(point.1), &element) == .success else { return nil }
        return element
    }
}
