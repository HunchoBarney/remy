import AppKit
import ApplicationServices
import CoreServices
import CryptoKit
import Foundation

extension NodeTools {
    // MARK: consent

    /// The deny list and the consequential-press check for one step, in the
    /// app with `pid`. `approval` releases exactly that step once, after the
    /// person's own yes on this Mac (LocalConsent). An unlabeled press goes
    /// ahead: screenshots name what the model clicks, and asking about every
    /// unnamed pixel made the old app unusable. Typing that holds a newline
    /// presses Return, so it's checked as Return too.
    func check(_ tool: String, _ args: [String: JSONValue], label: String?, pid: Int32?, approval: String?, near: (() -> String?)? = nil,
                       pressed: AXUIElement? = nil, batched: Bool = false) async -> NodeResult? {
        guard !finished else { return .failed("This request was stopped or ended.") }
        let decision = CuaPolicy.decide(tool: tool, args: args, elementText: label, standingGrant: true)
        if case .deny(let why) = decision { return .failed(why) }
        if let file = CodeSurfaces.runnable(tool, args, app: pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }, label: label),
           let stop = confirm(CodeSurfaces.openQuestion(file), step: "\(tool)|\(pid.map(String.init) ?? "")|runs|\(file)", approval: approval, tier: .tap) { return stop }
        if let pid, let app = NSRunningApplication(processIdentifier: pid), let kind = CodeSurfaces.kind(of: app.bundleIdentifier, label: label) {
            let pending = CodeSurfaces.pending(in: pid)
            let clipboard = { NSPasteboard.general.string(forType: .string) }
            let command = CodeSurfaces.command(tool, args, kind: kind, pending: pending, screen: codeText(in: pid, kind: kind), label: label, clipboard: clipboard)
            if let command, CodeSurfaces.canWaitForSpeech(tool, args), consent.stagedSpeechMayName(command, run: run?.id) {
                guard await canContinueAfterSpeechSettles() else { return .failed("This request was stopped.") }
                if CuaPolicy.typingTools.contains(tool), focusedIsSecure(in: pid) { return .failed("Refused: I never type passwords.") }
                let currentLabel = Self.focusTools.contains(tool) && args["element_token"]?.string == nil ? focusedLabel(in: pid) : label
                return await check(tool, args, label: currentLabel, pid: pid, approval: approval, near: near, pressed: pressed, batched: batched)
            }
            if let command, !CodeSurfaces.named(command, in: consent.said(run?.id), spoken: consent.spoke(run?.id)) {
                let step = [tool, String(pid), args["window_id"]?.integer.map(String.init) ?? "", "code", command].joined(separator: "|")
                if let stop = confirm(CodeSurfaces.question(command, kind: kind, app: app.localizedName ?? "that app"), step: step, approval: approval, tier: .tap) { return stop }
            }
            CodeSurfaces.remember(CodeSurfaces.pending(after: tool, args, ran: command != nil, pending: pending, clipboard: clipboard), in: pid)
            if command != nil { return nil }
        }
        switch decision {
        case .deny(let why): return .failed(why)
        case .askFirst(.unnamed):
            guard let shown = near?() ?? readConsequence(pid: pid, window: args["window_id"]?.integer, around: tool == "drag" ? nil : args["element_token"]?.string) else { break }
            return confirm(Consequence.unnamed.question(target: shown, dropping: tool == "drag"), step: Self.pressStep(tool, args, pid: pid, label: "unnamed"), approval: approval,
                           tier: Self.tier(of: shown))
        case .askFirst(.delete):
            return deleteCheck(tool, args, label: label, pid: pid, approval: approval, pressed: pressed, batched: batched)
        case .askFirst(let consequence) where consequence != .unnamed:
            let named = Self.tapConsequences.contains(consequence) || !Consequence.all(control: label ?? "").isDisjoint(with: Self.tapConsequences)
            let beside = named || !["press_key", "hotkey"].contains(tool) ? nil : formSubmit(tool, args, pid: pid)
            let paying = !named && CuaPolicy.pressTools.contains(tool) && paymentNear(pid: pid, window: args["window_id"]?.integer, around: args["element_token"]?.string)
            let guarded = named || paying || beside.map { !Consequence.all(control: $0).isDisjoint(with: Self.tapConsequences) } == true
            let app = pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
            return confirm(consequence.question(target: label ?? "", dropping: tool == "drag"), step: Self.pressStep(tool, args, pid: pid, label: label ?? ""), approval: approval,
                           tier: guarded ? .tap : .spoken,
                           quiet: guarded || !Self.spokenSend(label ?? "", app: app) || !CuaPolicy.pressTools.contains(tool) || tool == "invoke_menu"
                               || args["element_token"]?.string.flatMap { labels[$0] } != label)
        case .allow, .needsConfirm, .askFirst: break
        }
        if let shown = formSubmit(tool, args, pid: pid) {
            let field = label.map { "\u{201C}\($0)\u{201D}" } ?? "this field"
            let beside = shown == Self.unchecked ? "I couldn't check what it would submit" : "\u{201C}\(shown)\u{201D} is right there"
            let question = "That key in \(field) could submit it, and \(beside). Do you want me to press it? Say \u{201C}yes\u{201D}, or \u{201C}not yet\u{201D}."
            let app = pid.map(String.init) ?? ""
            let window = args["window_id"]?.integer.map(String.init) ?? ""
            let typed: String = (args["text"] ?? args["value"])?.string ?? ""
            return confirm(question, step: [tool, app, window, "submit", label ?? "", typed].joined(separator: "|"), approval: approval,
                           tier: shown == Self.unchecked ? .tap : Self.tier(of: shown))
        }
        let typed = CuaPolicy.typingTools.contains(tool) ? (args["text"] ?? args["value"])?.string ?? "" : ""
        guard typed.contains(where: \.isNewline) else { return nil }
        return await check("press_key", ["key": .string("return"), "text": .string(typed), "window_id": args["window_id"] ?? .null, "element_token": args["element_token"] ?? .null],
                     label: label, pid: pid, approval: approval)
    }

    /// KAR-455: a press that deletes is bound to the one item it acts on, read fresh at the press, and the question names
    /// it. His yes covers that item only (its name and its place or address): a replay that reads another item asks
    /// again. No single item, an item other than the one he named, or a delete inside a batch stops before dispatch.
    func deleteCheck(_ tool: String, _ args: [String: JSONValue], label: String?, pid: Int32?, approval: String?,
                             pressed: AXUIElement?, batched: Bool) -> NodeResult? {
        let control = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let that = control.isEmpty ? "that" : "\u{201C}\(control)\u{201D}"
        if batched {
            return .failed("I don't run a delete inside a batch: earlier steps or waits could change what it deletes. Run \(that) in its own call.")
        }
        let token = args["element_token"]?.string
        if token != nil, Self.focusTools.contains(tool) {
            return .failed("A delete key sent to an element token goes to an element I can't check against the screen now. Send \(that) without the token, so it acts on the selection I check.")
        }
        if token != nil, tool == "double_click" {
            return .failed("I press a delete once, so I didn't double-click \(that). Click it instead.")
        }
        var button: AXUIElement?
        if let token, CuaPolicy.pressTools.contains(tool), tool != "invoke_menu" {
            guard let pid, let found = tokenControl(token, pid: pid) else {
                return .failed("What's at \(that)'s place on screen isn't the control the last read showed there, so I didn't press it. Read the window again.")
            }
            button = found
        }
        let resolved = deletedItem(tool, args, pid: pid, pressed: pressed)
        let target: DestructiveTarget.Target
        var open = false
        switch resolved {
        case .unknown:
            return .failed("I can't tell which single item \(that) would delete, so I didn't press it. Ask him which item he means, then open or select just that one.")
        case .many(let items):
            let shown = items.prefix(3).map { "\u{201C}\($0)\u{201D}" }.joined(separator: ", ") + (items.count > 3 ? ", …" : "")
            return .failed("\(that.prefix(1).uppercased() + that.dropFirst()) would delete \(items.count) items (\(shown)), so I didn't press it. Ask him which one he means.")
        case .one(let found): target = found
        case .open(let found):
            target = found
            open = true
        }
        let said = consent.said(run?.id)
        if !DestructiveTarget.pointsOnly(said), !DestructiveTarget.named(target.name, in: said) {
            return .failed("\(that.prefix(1).uppercased() + that.dropFirst()) would delete \u{201C}\(target.name)\u{201D}, which isn't the item he named, so I didn't press it. Find the one he named first.")
        }
        if let stop = confirm(DestructiveTarget.question(control: control, item: target.name, open: open),
                              step: DestructiveTarget.step(Self.pressStep(tool, args, pid: pid, label: control), target, open: open), approval: approval, tier: .tap) {
            return stop
        }
        approvedDelete = target.name
        approvedPress = button
        return nil
    }

    /// The pressable control at an element token's place now, when its label is still the one the read gave the token.
    private func tokenControl(_ token: String, pid: Int32) -> AXUIElement? {
        guard let field = fields[token], Int32(exactly: field.pid) == pid, let read = labels[token] else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(field.rect.midX), Float(field.rect.midY), &hit) == .success else { return nil }
        var node = hit
        for _ in 0..<6 {
            guard let current = node else { return nil }
            if Self.pressable.contains(Self.attribute(current, kAXRoleAttribute) ?? "") {
                let names = [Self.attribute(current, kAXTitleAttribute), Self.attribute(current, kAXDescriptionAttribute), Self.label(of: current)]
                let wanted = read.trimmingCharacters(in: .whitespacesAndNewlines)
                return names.contains { $0?.trimmingCharacters(in: .whitespacesAndNewlines) == wanted } ? current : nil
            }
            node = Self.parent(of: current)
        }
        return nil
    }

    /// The item a delete acts on: what a drag picks up, a press's row, its list's selection, or the object its window has open.
    private func deletedItem(_ tool: String, _ args: [String: JSONValue], pid: Int32?, pressed: AXUIElement?) -> DestructiveTarget.Item {
        guard let pid else { return .unknown }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var point = pressed
        if point == nil, let token = tool == "drag" ? dragToken(args, pid: pid) : args["element_token"]?.string, let field = fields[token],
           Int32(exactly: field.pid) == pid {
            var element: AXUIElement?
            if AXUIElementCopyElementAtPosition(app, Float(field.rect.midX), Float(field.rect.midY), &element) == .success { point = element }
        }
        let selected = { (element: AXUIElement) -> [AXUIElement] in
            for key in [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute] {
                var value: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success, let list = value as? [AXUIElement], !list.isEmpty { return list }
            }
            return []
        }
        let name = { (element: AXUIElement) -> String? in
            (Self.attribute(element, kAXRoleAttribute) == "AXTextField" ? Self.attribute(element, kAXValueAttribute) : nil) ?? Self.label(of: element)
        }
        let place = { (element: AXUIElement) -> String in
            var index: CFTypeRef?
            let at = AXUIElementCopyAttributeValue(element, kAXIndexAttribute as CFString, &index) == .success ? (index as? Int).map(String.init) ?? "" : ""
            let frame = Panes.frame(of: element).map { "\(Int($0.minX)),\(Int($0.minY)),\(Int($0.width))x\(Int($0.height))" } ?? ""
            var link: CFTypeRef?
            let file = AXUIElementCopyAttributeValue(element, kAXURLAttribute as CFString, &link) == .success
                ? ((link as? URL)?.absoluteString ?? (link as? String)) : nil
            return [file.map { "url " + $0 }, "ax \(CFHash(element))", "row \(at)@\(frame)"].compactMap { $0 }.joined(separator: " ")
        }
        let page = { (area: AXUIElement) -> DestructiveTarget.Target? in
            guard let url = Self.url(of: area), DestructiveTarget.singleObject(url) else { return nil }
            return DestructiveTarget.Target(name: Self.attribute(area, kAXTitleAttribute).flatMap { $0.isEmpty ? nil : $0 } ?? url.absoluteString, id: url.absoluteString)
        }
        let focus = tool == "drag" ? nil : focused(in: pid)
        return DestructiveTarget.item(pressed: point, byPoint: tool != "invoke_menu" && CuaPolicy.pressTools.union(["right_click", "drag"]).contains(tool),
                                      drag: tool == "drag", focused: focus, opened: tool == "drag" ? nil : Self.openedDocument(pid: pid, near: point ?? focus),
                                      parent: { Self.parent(of: $0) }, children: { Self.children(of: $0) }, role: { Self.attribute($0, kAXRoleAttribute) },
                                      label: name, selected: selected, id: place, page: page)
    }

    /// The document file the window around `element` (else the app's focused window) has open, by its AXDocument.
    private static func openedDocument(pid: Int32, near element: AXUIElement?) -> DestructiveTarget.Target? {
        var value: CFTypeRef?
        var window: AXUIElement?
        if let element, AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &value) == .success,
           let found = axElement(value) {
            window = found
        } else {
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 0.25)
            if AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &value) == .success {
                window = axElement(value)
            }
        }
        guard let window, let document = attribute(window, kAXDocumentAttribute), let url = URL(string: document), url.isFileURL,
              !url.lastPathComponent.isEmpty else { return nil }
        return DestructiveTarget.Target(name: url.lastPathComponent, id: url.path)
    }

    /// The element token a pixel drag starts on, from this run's newest read of its window: the smallest one under its start.
    private func dragToken(_ args: [String: JSONValue], pid: Int32) -> String? {
        guard let window = args["window_id"]?.integer, let read = latestRead[window],
              let x = args["from_x"]?.double, let y = args["from_y"]?.double else { return nil }
        return pixels.filter { token, rect in
            token.split(separator: ":").first.map(String.init) == read && fields[token].map { Int32(exactly: $0.pid) == pid && $0.window == window } == true
                && rect.contains(CGPoint(x: x, y: y))
        }.min { ($0.value.width * $0.value.height, $0.key) < ($1.value.width * $1.value.height, $1.key) }?.key
    }

    func canContinueAfterSpeechSettles() async -> Bool {
        await consent.waitForSpeech(run?.id) && !Task.isCancelled && !finished
    }

    /// The step a press's yes releases: the control, and where it is (its element token, pixel, menu path or drag points),
    /// so his yes to one Send never presses another Send in the same window (JARA-174 gap 12).
    static func pressStep(_ tool: String, _ args: [String: JSONValue], pid: Int32?, label: String) -> String {
        let place: String = ["x", "y", "element_token", "path", "from_x", "from_y", "to_x", "to_y"].compactMap { args[$0].map { "\($0)" } }.joined(separator: ",")
        let app: String = pid.map(String.init) ?? ""
        let window: String = args["window_id"]?.integer.map(String.init) ?? ""
        let typed: String = (args["text"] ?? args["value"])?.string ?? ""
        return [tool, app, window, label, place, typed].joined(separator: "|")
    }

    /// A control label that plainly sends a message or post, so his yes to it counts from anywhere (owner: email, texts and
    /// posts). Submit, Share, Call and the like keep the quiet-room rule.
    static let plainSend = #/(?i)^\s*(send|send message|send email|send now|reply|reply all|post|forward|tweet|publish)\s*$/#

    /// Apps where a plain Send is a message or post. A Send on a web page or in any other app could be a payment's
    /// confirmation, so it keeps the quiet-room rule.
    static let messagingApps: Set<String> = [
        "com.apple.MobileSMS", "com.apple.mail", "com.tinyspeck.slackmacgap", "com.hnc.Discord", "net.whatsapp.WhatsApp", "desktop.WhatsApp",
        "ru.keepcoder.Telegram", "org.telegram.desktop", "org.whispersystems.signal-desktop", "com.microsoft.Outlook", "com.microsoft.teams2",
    ]

    /// A press his yes counts for from anywhere: a plain Send in a messaging app.
    static func spokenSend(_ label: String, app: String?) -> Bool {
        label.contains(plainSend) && app.map(messagingApps.contains) == true
    }

    /// A Pay control this run read beside the pressed one, so a plain Send on a payment screen takes a tap.
    func paymentNear(pid: Int32?, window: Int?, around token: String?) -> Bool {
        guard let pid, let token, let area = fields[token]?.rect.insetBy(dx: -240, dy: -160) else { return false }
        return fields.contains { other, field in
            other != token && Int32(exactly: field.pid) == pid && (window == nil || field.window == window) && area.intersects(field.rect)
                && labels[other].map { Consequence.all(control: $0).contains(.pay) } == true
        }
    }

    /// The owner's line (KAR-353, 11-30): a tap only for paying, deleting, and account or security changes. A press
    /// takes the tier of what it does, so window control is never a way round it (JARA-116).
    static let tapConsequences: Set<Consequence> = [.pay, .account, .delete, .permission, .restart]
    /// A shortcut can do anything, so his yes to one takes a tap (JARA-229).
    static let tapSteps: Set<String> = ["delete_event", "run_shortcut"]

    /// The tier for a control Remy found but couldn't name a consequence for: a tap, unless it's plainly a send.
    static func tier(of shown: String) -> LocalConsent.Tier {
        let found = Consequence.all(control: shown)
        return !found.isEmpty && found.isSubset(of: [.send, .call]) ? .spoken : .tap
    }

    /// A phone question's tier from what PhoneSafety found on the screen: a payment, delete or sign-in approval takes a
    /// tap whatever the button says (PhoneSafety leaves a chat's own words out of a Send in its composer, so Send in a
    /// chat that mentions deleting stays spoken); otherwise only a button whose label names nothing but a send or post
    /// (or Return after typing a message or on a post) can take a spoken yes.
    static func phoneTier(_ question: String) -> LocalConsent.Tier {
        if ["a payment or order", "a sign-in approval", "a delete"].contains(where: question.contains) { return .tap }
        if question.hasPrefix("Swipe across") { return .tap }
        if question.hasPrefix("Press Return to send") || question.hasPrefix("Tap what looks like Send") { return .spoken }
        if question.hasPrefix("Press Return on your iPhone"), question.hasSuffix("showing a post?") { return .spoken }
        guard let open = question.firstIndex(of: "\u{201C}"), let close = question[open...].firstIndex(of: "\u{201D}") else { return .tap }
        let label = String(question[question.index(after: open)..<close])
        if label.contains(PhoneSafety.protected) { return .tap }
        if Consequence.all(control: label).isEmpty, !Set(ContactsLookup.words(label)).isDisjoint(with: ["publish", "tweet", "upload"]) { return .spoken }
        return tier(of: label)
    }

    /// A short, stable fingerprint of what a step sends, so his yes covers exactly that send.
    static func digest(_ value: Any) -> String {
        let data = (value as? [String: JSONValue]).flatMap { try? JSONSerialization.data(withJSONObject: JSONValue.object($0).foundation ?? [:], options: .sortedKeys) }
            ?? Data(String(describing: value).utf8)
        return SHA256.hash(data: data).prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    /// The clipboard text any run read in the last ten minutes, so an address that would carry it off the Mac asks first,
    /// in that run or a later one.
    static var copied: [(text: String, at: ContinuousClock.Instant)] = []
    static let copiedLifetime: Duration = .seconds(10 * 60)
    static func carriesCopied(_ url: String, now: ContinuousClock.Instant = .now) -> Bool {
        copied.contains { now - $0.at < copiedLifetime && carries(url, $0.text) }
    }

    /// Password managers: Remy never reads, screenshots or types in them, whoever asks.
    static let passwordManagers: Set<String> = [
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.apple.keychainaccess", "com.apple.Passwords",
        "com.lastpass.LastPass", "com.dashlane.dashlanephonefinal", "in.sinew.Enpass-Desktop", "org.keepassxc.keepassxc",
    ]
    static let pathRefusal = "Apps open by name, never by a path: opening a file there could run it as a program."
    static let passwordManagerRefusal = "Refused: Remy never reads or types in a password manager. Open it yourself."

    static func isPasswordManager(_ pids: [Int32]) -> Bool {
        pids.contains { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier.map(passwordManagers.contains) == true }
    }

    /// Whether an address carries copied text: all of it, or any word of it eight characters or longer.
    static func carries(_ url: String, _ copied: String) -> Bool {
        let address = (url.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? url).lowercased()
        let text = copied.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if text.count >= 4, address.contains(text) { return true }
        return text.split(whereSeparator: \.isWhitespace).contains { $0.count >= 8 && address.contains($0) }
    }

    static func pressLabel(_ element: AXUIElement) -> String? {
        var node: AXUIElement? = element
        for _ in 0..<6 {
            guard let current = node else { break }
            let role = attribute(current, kAXRoleAttribute) ?? ""
            if textEntry.contains(role) { return label(of: current) }
            if pressable.contains(role) { return label(of: current) ?? label(of: element) }
            node = parent(of: current)
        }
        return label(of: element)
    }

    /// Fields a person types in: text a hit test finds inside one is what's typed there, never the field's name.
    static let textEntry: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]

    /// Roles a press acts on, whose label is what the press does.
    private static let pressable: Set<String> = ["AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXMenuBarItem", "AXCheckBox", "AXRadioButton"]

    static func parent(of element: AXUIElement) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &value) == .success else { return nil }
        return axElement(value)
    }

    static func children(of element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    /// What a press nobody can name, or a key that could submit a form, asks about: a Send, Pay or Delete nearby. A Share
    /// button opens a sheet that asks for itself, and sits in most toolbars, so it doesn't count.
    private static let submitting: Set<Consequence> = [.pay, .send, .delete]
    static func submits(_ label: String) -> Bool {
        let found = Consequence.all(control: label)
        if found.contains(.account), !label.contains(#/(?i)^\s*(sign|log) ?in\s*$/#) { return true }
        guard !found.isDisjoint(with: submitting) else { return false }
        return !label.lowercased().contains("share")
    }

    /// A Send, Pay or Delete this run read in that window, beside the pressed element when its frame is known.
    func readConsequence(pid: Int32?, window: Int?, around token: String? = nil) -> String? {
        guard let pid else { return nil }
        let area = token.flatMap { fields[$0]?.rect }.map { $0.insetBy(dx: -240, dy: -160) }
        for token in fields.keys.sorted() {
            guard let field = fields[token], Int32(exactly: field.pid) == pid, window == nil || field.window == window,
                  area.map({ $0.intersects(field.rect) }) != false, let label = labels[token], Self.submits(label) else { continue }
            return label
        }
        return nil
    }

    /// What nearby and formSubmit give when they couldn't finish looking: the scan ran out of time or elements, or the
    /// focused element couldn't be read. It still asks, without naming a control.
    static let unchecked = ""

    /// A Send, Pay or Delete control around an element: up to a few containers up, short of the whole page or window,
    /// then that container's controls, within a budget of elements and time so a stalled app can't hang Remy. A scan
    /// that runs out of either gives unchecked, so it asks rather than presses.
    static func nearby<Node>(_ start: Node, parent: (Node) -> Node?, children: (Node) -> [Node], role: (Node) -> String?, label: (Node) -> String?,
                             levels: Int = 4, budget: Int = 200, deadline: ContinuousClock.Instant = .now + .milliseconds(300)) -> String? {
        var scope = start
        for _ in 0..<levels {
            guard let up = parent(scope), !["AXWebArea", "AXWindow", "AXApplication"].contains(role(up) ?? "") else { break }
            scope = up
        }
        var queue = [scope]
        var seen = 0
        while !queue.isEmpty, seen < budget, ContinuousClock.now < deadline {
            let node = queue.removeFirst()
            seen += 1
            if pressable.contains(role(node) ?? ""), let text = label(node), submits(text) { return text }
            queue += children(node)
        }
        return queue.isEmpty ? nil : unchecked
    }

    static func nearby(_ element: AXUIElement) -> String? {
        let patient = { (element: AXUIElement) in AXUIElementSetMessagingTimeout(element, 0.25) }
        patient(element)
        return nearby(element, parent: { patient($0); return parent(of: $0) }, children: { patient($0); return children(of: $0) },
                      role: { patient($0); return attribute($0, kAXRoleAttribute) }, label: { label(of: $0) })
    }

    /// The Send, Pay or Delete a key would submit to: Return in any field (a checkout's card number, a chat's "Ask
    /// anything", an unlabelled box) submits its form, and Space or Return on an unlabelled button presses it. ⌃, ⌥ and ⇧
    /// Return submit like Return. When focus can't be read, a Return gives unchecked and asks.
    func formSubmit(_ tool: String, _ args: [String: JSONValue], pid: Int32?) -> String? {
        let keys = CuaPolicy.keyNames(args)
        let returnKeys: Set<String> = ["return", "enter", "kp_enter"]
        let returns = !keys.isDisjoint(with: returnKeys)
        let pressed = returns ? keys.isSubset(of: returnKeys.union(["shift", "ctrl", "alt", "option", "opt"])) : keys.contains("space") && keys.isSubset(of: ["space", "shift"])
        guard ["press_key", "hotkey"].contains(tool), pressed else { return nil }
        if let token = args["element_token"]?.string {
            guard returns || labels[token] == nil else { return nil }
            return readConsequence(pid: pid, window: args["window_id"]?.integer, around: token)
        }
        guard let element = focused(in: pid) else { return returns ? Self.unchecked : nil }
        let button = Self.pressable.contains(Self.attribute(element, kAXRoleAttribute) ?? "")
        guard returns || button else { return nil }
        return Self.nearby(element)
    }

    /// What a pixel drag drops on, from this run's newest read of its window: among the elements whose screenshot frame
    /// holds the drop point, the smallest whose label a drop asks about (a compose area holding a labelled chip still
    /// sends), else the smallest of them all, nil when it has no label so it asks as unnamed. cua-driver drags by pixel
    /// only, so no element token names it.
    func dropLabel(_ args: [String: JSONValue], pid: Int32?) -> String? {
        guard let pid, let window = args["window_id"]?.integer, let read = latestRead[window],
              let x = args["to_x"]?.double, let y = args["to_y"]?.double else { return nil }
        let under = pixels.filter { token, rect in
            guard token.split(separator: ":").first.map(String.init) == read, let field = fields[token], Int32(exactly: field.pid) == pid,
                  field.window == window else { return false }
            return rect.contains(CGPoint(x: x, y: y))
        }.sorted { ($0.value.width * $0.value.height, $0.key) < ($1.value.width * $1.value.height, $1.key) }
        return under.compactMap { labels[$0.key] }.first { CuaPolicy.dropConsequence($0) != nil } ?? under.first.flatMap { labels[$0.key] }
    }

    /// The label a run_steps step's check reads. A drag's is only what its drop point lands on in this run's reads, never
    /// a token or name the model gave the step, so no argument can make a drop on the Trash harmless. A drag step without
    /// its own window_id drops in the batch's window, as cua-driver finds it.
    func stepLabel(_ name: String, _ stepArgs: [String: JSONValue], batch: [String: JSONValue] = [:], pid: Int32?) -> String? {
        if name == "drag" { return dropLabel(stepArgs.merging(batch.filter { $0.key == "window_id" }) { step, _ in step }, pid: pid) }
        return stepArgs["element_token"]?.string.flatMap { labels[$0] }
            ?? (name == "invoke_menu" ? stepArgs["path"]?.array?.last?.string : nil)
            ?? (Self.focusTools.contains(name) ? focusedLabel(in: pid) : Self.selectorLabel(name, stepArgs))
    }

    /// The label a run_steps step's own selector gives its press, only when it names a Send, Pay or Delete: the model
    /// wrote it, so it can add a question but never stand in for what the screen says.
    static func selectorLabel(_ tool: String, _ args: [String: JSONValue]) -> String? {
        guard CuaPolicy.pressTools.contains(tool), let name = (args["name"] ?? args["label"])?.string, Consequence.of(control: name) != nil else { return nil }
        return name
    }

    /// The focused element in the app Remy is acting in, which may sit behind
    /// the person's own front app; system-wide only when no app is known.
    func focused(in pid: Int32?) -> AXUIElement? {
        var value: CFTypeRef?
        let root = pid.map(AXUIElementCreateApplication) ?? AXUIElementCreateSystemWide()
        guard AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &value) == .success else { return nil }
        return axElement(value)
    }

    func focusedLabel(in pid: Int32?) -> String? { focused(in: pid).flatMap { Self.label(of: $0) } }

    /// What a code surface shows where Remy is typing: a terminal's last line, or a script editor's script.
    private func codeText(in pid: Int32, kind: CodeSurfaces.Kind) -> String? {
        guard let element = focused(in: pid), let value = Self.attribute(element, kAXValueAttribute) else { return nil }
        switch kind {
        case .terminal: return value.split(whereSeparator: \.isNewline).last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.map(String.init)
        case .scriptEditor: return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
        }
    }

    func focusedIsSecure(in pid: Int32?) -> Bool {
        guard let element = focused(in: pid) else { return false }
        let role = Self.attribute(element, kAXRoleAttribute) ?? ""
        let subrole = Self.attribute(element, kAXSubroleAttribute) ?? ""
        return DriveCandidates.isSecure(role: role + " " + subrole, label: Self.label(of: element) ?? "")
    }

    /// An element's name: its title, description, help or placeholder; for text, a button or a link, the text it
    /// shows (a web link or a custom button often has nothing else). A text field's value is what's typed in it, never its name.
    static func label(of element: AXUIElement, depth: Int = 0) -> String? {
        for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute as String] {
            if let text = attribute(element, key as String), !text.isEmpty { return text }
        }
        let role = attribute(element, kAXRoleAttribute) ?? ""
        guard role == "AXStaticText" || pressable.contains(role) else { return nil }
        if let value = attribute(element, kAXValueAttribute), !value.isEmpty { return value }
        guard depth < 2 else { return nil }
        return children(of: element).prefix(6).lazy.compactMap { label(of: $0, depth: depth + 1) }.first
    }

    static func attribute(_ element: AXUIElement, _ key: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
        return value as? String
    }
}
