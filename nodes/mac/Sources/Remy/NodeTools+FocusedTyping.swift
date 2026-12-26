import AppKit
import ApplicationServices
import CoreServices
import Foundation
import IOKit
import os

extension NodeTools {
    func typeFocused(_ text: String, approval: String?) async throws -> NodeResult {
        let text = String(String.UnicodeScalarView(text.unicodeScalars.map {
            CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : $0
        }))
        guard !text.trimmingCharacters(in: .whitespaces).isEmpty else { return .failed("What should I type?") }
        let hid = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
        guard hid != 0 else { return .failed("I couldn't detect keyboard or mouse activity safely, so I didn't type.") }
        defer { IOObjectRelease(hid) }
        guard let inputAtStart = FocusedTyping.lastPhysicalInput(hid) else {
            return .failed("I couldn't detect keyboard or mouse activity safely, so I didn't type.")
        }
        var interrupted = false
        guard let monitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel], handler: { event in
            if event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0 { interrupted = true }
        }) else { return .failed("I couldn't monitor the focus safely, so I didn't type.") }
        defer { NSEvent.removeMonitor(monitor) }
        func inputUnchanged() -> Bool {
            !interrupted && !finished && !Task.isCancelled
                && (FocusedTyping.lastPhysicalInput(hid).map { $0.overlaps(inputAtStart) } == true)
        }
        guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != ProcessInfo.processInfo.processIdentifier else {
            return .failed("I couldn't identify a focused text field.")
        }
        let pid = front.processIdentifier
        if Self.isPasswordManager([pid]) { return .failed(Self.passwordManagerRefusal) }
        try claim(pid)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        Self.exposeWebContent(of: front)
        func frontWindow() -> AXUIElement? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success else { return nil }
            return axElement(value)
        }
        func settable(_ field: AXUIElement, _ name: String) -> Bool {
            var result = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(field, name as CFString, &result) == .success && result.boolValue
        }
        func secure(_ field: AXUIElement) -> Bool {
            let role = (Self.attribute(field, kAXRoleAttribute) ?? "") + " " + (Self.attribute(field, kAXSubroleAttribute) ?? "")
            return DriveCandidates.isSecure(role: role, label: Self.label(of: field) ?? "")
        }
        func entry(_ element: AXUIElement) -> Bool {
            Self.textEntry.contains(Self.attribute(element, kAXRoleAttribute) ?? "")
                || (settable(element, kAXValueAttribute) && Self.typingSelection(element) != nil)
        }
        var current = focused(in: pid)
        for _ in 0..<20 where current.map(entry) != true {
            try? await Task.sleep(for: .milliseconds(50))
            current = focused(in: pid)
        }
        guard let axWindow = frontWindow() else { return .failed("I couldn't identify the front window.") }
        AXUIElementSetMessagingTimeout(axWindow, 0.12)
        let field: AXUIElement
        let secureRefusal = NodeResult(ok: false, error: "Refused: I never type passwords.", resultCode: "secure_field")
        if let current, secure(current) { return secureRefusal }
        if let current, entry(current) {
            field = current
        } else {
            let candidates = Self.descendants(of: axWindow, depth: 14).filter { entry($0) && settable($0, kAXValueAttribute) }
            guard candidates.count == 1 else { return .failed("I couldn't identify a single text field in the front window.") }
            field = candidates[0]
        }
        AXUIElementSetMessagingTimeout(field, 0.12)
        guard !secure(field) else { return secureRefusal }
        if let said = unlanded.refusal(for: field, same: { CFEqual($0, $1) }) { return .failed(said) }
        let appName = front.localizedName ?? "the app"
        let label = Self.label(of: field)
        let place = label.map { "“\($0)” in \(appName)" } ?? appName
        let codeKind = CodeSurfaces.kind(of: front.bundleIdentifier, label: label)
        let priorCommand = codeKind == nil ? nil : CodeSurfaces.pending(in: pid)
        var typingOutcome: FocusedTyping.Outcome?
        defer {
            if codeKind != nil {
                CodeSurfaces.remember(typingOutcome == .verified || typingOutcome == .unconfirmed ? nil : priorCommand, in: pid)
            }
        }
        if let stop = await check("type_text", ["text": .string(text)], label: label, pid: pid, approval: approval) { return stop }
        func sameWindow() -> Bool {
            frontWindow().map { CFEqual($0, axWindow) } == true && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
                && inputUnchanged()
        }
        func sameField() -> Bool {
            focused(in: pid).map { CFEqual($0, field) } == true && !secure(field) && sameWindow()
        }
        let stillFocused = focused(in: pid)
        guard sameWindow(), current.map({ saved in stillFocused.map { CFEqual(saved, $0) } == true }) ?? (stillFocused == nil),
              stillFocused.map({ !secure($0) }) != false else {
            return .failed("The focused field changed before I could type.")
        }
        let native = Self.nativeField(field, in: axWindow)
        guard let window = Self.focusedTypingWindow(pid: pid, frame: Panes.frame(of: axWindow)) else {
            return .failed("I couldn't identify the exact window for \(place), so I didn't type.")
        }
        func sameTarget() -> Bool {
            Self.focusedTypingWindow(pid: pid, frame: Panes.frame(of: axWindow))?.id == window.id && sameField()
        }
        let terminal = codeKind == .terminal
        let directSelection = !terminal && native && settable(field, kAXSelectedTextAttribute)
        if current.map({ CFEqual($0, field) }) != true {
            guard directSelection else { return .failed("I couldn't establish focus in \(place), so I didn't type.") }
            AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
        guard sameField() else { return .failed("I couldn't focus \(place), so I didn't type.") }

        let before = Self.typingValue(field)
        let selection = Self.typingSelection(field)
        let directValue = !terminal && before?.isEmpty == true && settable(field, kAXValueAttribute)
        let driver = CGPreflightScreenCaptureAccess() ? (try? await cua()) : nil
        let beforeImage: CGImage?
        if let driver, let fieldFrame = Panes.frame(of: field), sameField() {
            beforeImage = await Self.typingCapture(driver, session: session, pid: pid, window: window, field: fieldFrame)
        } else {
            beforeImage = nil
        }
        guard before != nil || beforeImage != nil else {
            return .failed("\(appName) doesn't expose the text in \(place) and I can't capture the screen to read it back, so I didn't type.")
        }
        func unchanged() -> Bool {
            sameTarget() && Self.typingValue(field) == before && Self.typingSelection(field) == selection
                && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && inputUnchanged()
        }
        guard unchanged() else { return .failed("The text or selection in \(place) changed before I could type.") }
        let target = TypingTarget(front: front, app: app, pid: pid, appName: appName, place: place, window: window,
                                  field: field, current: current, terminal: terminal, native: native,
                                  directSelection: directSelection, directValue: directValue,
                                  before: before, selection: selection, driver: driver, beforeImage: beforeImage)
        let result = await deliverTyping(text, to: target, inputUnchanged: inputUnchanged, sameTarget: sameTarget, unchanged: unchanged)
        typingOutcome = result.outcome
        return result.reply
    }

    private static func nativeField(_ field: AXUIElement, in axWindow: AXUIElement) -> Bool {
        var ancestor: AXUIElement? = field
        var roles: [String] = []
        var reachedWindow = false
        for _ in 0..<32 {
            guard let element = ancestor, let role = Self.attribute(element, kAXRoleAttribute) else { break }
            roles.append(role)
            if CFEqual(element, axWindow) { reachedWindow = true; break }
            ancestor = Self.parent(of: element)
        }
        return FocusedTyping.isNative(roles: roles, reachedWindow: reachedWindow)
    }

    private struct TypingTarget {
        let front: NSRunningApplication
        let app: AXUIElement
        let pid: Int32
        let appName: String
        let place: String
        let window: TypingWindow
        let field: AXUIElement
        let current: AXUIElement?
        let terminal: Bool
        let native: Bool
        let directSelection: Bool
        let directValue: Bool
        let before: String?
        let selection: NSRange?
        let driver: CuaConnection?
        let beforeImage: CGImage?
    }

    private struct TypingReport {
        var methods: [String] = []
        var verification = "none"
        var clipboardRestorationFailed = false
        var refusal: String
    }

    private func deliverTyping(_ text: String, to target: TypingTarget, inputUnchanged: @MainActor () -> Bool,
                               sameTarget: @MainActor () -> Bool, unchanged: @MainActor () -> Bool) async
        -> (outcome: FocusedTyping.Outcome, reply: NodeResult) {
        let field = target.field, pid = target.pid, before = target.before
        var report = TypingReport(refusal: "I couldn't find a way to type into \(target.place), so I didn't type.")
        var beforeOCR: [String]?
        func confirmsAX(_ typed: String, until deadline: ContinuousClock.Instant) async -> Bool {
            guard before != nil else { return false }
            while ContinuousClock.now < deadline, sameTarget() {
                if FocusedTyping.landed(typed, before: before, after: Self.typingValue(field), selection: target.selection), sameTarget() {
                    return true
                }
                try? await Task.sleep(for: .milliseconds(25))
            }
            return false
        }
        func shownBefore() async -> [String]? {
            if beforeOCR == nil, let beforeImage = target.beforeImage { beforeOCR = (try? await LivePhoneHands.recognize(beforeImage))?.map(\.text) }
            return beforeOCR
        }
        func shownNow() async -> [String]? {
            guard sameTarget(), let driver = target.driver, let frame = Panes.frame(of: field),
                  let image = await Self.typingCapture(driver, session: session, pid: pid, window: target.window, field: frame),
                  sameTarget(), let lines = try? await LivePhoneHands.recognize(image), sameTarget() else { return nil }
            return lines.map(\.text)
        }
        func verifies(_ typed: String) async -> Bool {
            if await confirmsAX(typed, until: .now + .milliseconds(target.native ? 1000 : 1500)) {
                report.verification = "ax"
                return true
            }
            guard let old = await shownBefore(), let new = await shownNow(), FocusedTyping.seen(typed, before: old, after: new) else {
                return false
            }
            report.verification = "ocr"
            return true
        }
        func untouched() async -> Bool {
            for _ in 0..<5 {
                guard unchanged() else { return false }
                try? await Task.sleep(for: .milliseconds(200))
            }
            guard unchanged() else { return false }
            if before != nil, target.native || target.beforeImage == nil { return true }
            guard !FocusedTyping.words(text).isEmpty, let old = await shownBefore(), let new = await shownNow(), unchanged() else {
                return false
            }
            return FocusedTyping.shown(old) == FocusedTyping.shown(new)
        }

        let source = CGPreflightPostEventAccess() ? CGEventSource(stateID: .privateState) : nil
        let blockedModifiers: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]
        var deadline = ContinuousClock.now + .seconds(15)
        func eligible(_ requireUnchanged: Bool = false) -> Bool {
            (requireUnchanged ? unchanged() : sameTarget())
                && ContinuousClock.now < deadline && CGEventSource.flagsState(.hidSystemState).intersection(blockedModifiers).isEmpty
                && inputUnchanged()
        }
        func startable() -> Bool {
            unchanged() && target.current.map({ CFEqual($0, field) }) == true && target.front.bundleIdentifier != "com.apple.ScreenSharing"
        }
        func keys() async -> FocusedTyping.Attempt {
            guard !target.terminal, before != nil, startable() else { return .unavailable }
            guard let source else {
                report.refusal = "I couldn't send keystrokes to \(target.appName), so I didn't type into \(target.place)."
                return .unavailable
            }
            deadline = ContinuousClock.now + .seconds(15)
            report.methods.append("keys")
            return await FocusedTyping.sendKeys(text, canSend: { eligible() }, post: { key in
                Self.postTypingKey(key, source: source, pid: pid, eligible: { eligible() })
            }, confirmPrefix: { await confirmsAX($0, until: deadline) })
        }

        let result = await FocusedTyping.deliver(tryAX: target.directSelection || target.directValue, ax: {
            guard unchanged(), Self.typingValue(field) == before,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, inputUnchanged() else { return .unavailable }
            report.methods.append("ax")
            let attribute = target.directValue ? kAXValueAttribute : kAXSelectedTextAttribute
            let status = AXUIElementSetAttributeValue(field, attribute as CFString, text as CFTypeRef)
            if status == .success { return .sent }
            if [.attributeUnsupported, .notImplemented].contains(status), unchanged() { report.methods.removeLast(); return .refused }
            return .unknown
        }, fallback: {
            guard startable() else { return .unavailable }
            deadline = ContinuousClock.now + .seconds(15)
            let menu = Self.pasteItem(in: target.app, accessory: target.front.activationPolicy == .accessory)
            if target.terminal {
                guard case .item = menu, Self.idleTerminal(target.front.bundleIdentifier, pid: pid) else {
                    report.refusal = "I couldn't verify that the terminal was at an idle shell prompt, so I didn't paste."
                    return .unavailable
                }
            }
            if case .unavailable = menu {
                report.refusal = "I couldn't find a usable Paste in \(target.appName), so I didn't paste into \(target.place)."
                return .unavailable
            }
            guard let clipboard = FocusedTypingClipboard(.general) else {
                report.refusal = "The clipboard holds something I can't safely put back, such as a password, so I didn't paste into \(target.place)."
                return .unavailable
            }
            defer {
                if !clipboard.restore() {
                    report.clipboardRestorationFailed = true
                    Self.log.error("focused_typing_clipboard_restore_failed")
                }
            }
            guard eligible(), clipboard.install(text) else { return .unavailable }
            switch menu {
            case .item(let item):
                guard !target.terminal || Self.idleTerminal(target.front.bundleIdentifier, pid: pid) else { return .unavailable }
                guard Self.pasteEnabled(item), eligible(true), clipboard.ownsClipboard, inputUnchanged() else { return .unavailable }
                report.methods.append("edit_paste")
                _ = AXUIElementPerformAction(item, kAXPressAction as CFString)
            case .missing:
                guard !target.terminal, let source, let chord = Self.pasteChord(source), eligible(true), clipboard.ownsClipboard,
                      inputUnchanged() else { return .unavailable }
                report.methods.append("cmd_v")
                chord.forEach { $0.postToPid(pid) }
            case .unavailable: return .unavailable
            }
            let pasted = ContinuousClock.now
            if eligible(), await verifies(text), eligible() { return .verified }
            await Task.detached { try? await Task.sleep(until: pasted + .seconds(2), clock: .continuous) }.value
            return .unknown
        }, retry: { await keys() }, verify: { await verifies(text) }, untouched: { await untouched() })
        return await typingReply(result, text: text, target: target, report: report, sameTarget: sameTarget,
                                 shownBefore: shownBefore, shownNow: shownNow)
    }

    private static func postTypingKey(_ key: String, source: CGEventSource, pid: Int32, eligible: @MainActor () -> Bool) -> Bool {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { return false }
        let units = Array(key.utf16)
        units.withUnsafeBufferPointer { buffer in
            down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
            up.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
        }
        down.flags = []; up.flags = []
        guard eligible() else { return false }
        down.postToPid(pid)
        up.postToPid(pid)
        return true
    }

    private func typingReply(_ result: FocusedTyping.Outcome, text: String, target: TypingTarget, report: TypingReport,
                             sameTarget: @MainActor () -> Bool, shownBefore: @MainActor () async -> [String]?,
                             shownNow: @MainActor () async -> [String]?) async -> (outcome: FocusedTyping.Outcome, reply: NodeResult) {
        let place = target.place, field = target.field, methods = report.methods
        var verification = report.verification
        var typingOutcome = result
        var reply: NodeResult
        switch result {
        case .verified:
            reply = NodeResult(text: verification == "ocr" ? "Typed in \(place) and saw the words there." : "Typed in \(place) and read it back.",
                               effect: "confirmed")
        case .notTyped: reply = .failed(report.refusal)
        case .notLanded:
            let tried = methods.map { $0 == "ax" ? "setting the text" : $0 == "keys" ? "typing the keys" : "pasting" }
            reply = .failed("Nothing showed up in \(place) after \(tried.joined(separator: " and then ")), so it's still as it was.")
        case .unconfirmed:
            var shown: FocusedTyping.Readback?
            if sameTarget() {
                if let before = target.before, let after = Self.typingValue(field) {
                    shown = FocusedTyping.readback(text, before: before, after: after, selection: target.selection)
                    if shown == .landed { verification = "ax" }
                }
                if shown == nil || shown == .unchanged, let old = await shownBefore(), let new = await shownNow() {
                    shown = FocusedTyping.readback(text, before: old, after: new)
                    if shown == .landed { verification = "ocr" }
                }
            }
            switch shown {
            case .landed where sameTarget():
                typingOutcome = .verified
                reply = NodeResult(text: verification == "ocr" ? "Typed in \(place) and saw the words there." : "Typed in \(place) and read it back.",
                                   effect: "confirmed")
            case .twice:
                reply = .unsure("Your words show up twice in \(place), so I stopped and didn't type again.")
                reply.resultCode = "typing_twice"
            case .altered, .landed:
                reply = .unsure("\(place) changed but doesn't show exactly your words, so I stopped and didn't type again.")
                reply.resultCode = "typing_altered"
            case .unchanged, nil:
                reply = .unsure("I couldn't confirm the words appeared in \(place), so I didn't type them again.")
            }
        }
        if FocusedTyping.closesField(typingOutcome, writes: methods.count) {
            unlanded.remember(field, said: reply.error ?? "")
        }
        if report.clipboardRestorationFailed {
            if reply.ok { reply.text = (reply.text ?? "") + " I couldn't restore the clipboard." }
            else { reply.error = (reply.error ?? "") + " I couldn't restore the clipboard." }
        }
        reply.typingMethod = methods.isEmpty ? nil : methods.joined(separator: "+")
        reply.typingVerification = verification
        return (typingOutcome, reply)
    }

    private enum PasteItem { case item(AXUIElement), missing, unavailable }

    private static func pasteItem(in app: AXUIElement, accessory: Bool) -> PasteItem {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute as CFString, &value)
        if result == .noValue || (result == .success && value == nil) {
            var attributes: CFArray?
            guard AXUIElementCopyAttributeNames(app, &attributes) == .success, attributes != nil else { return .unavailable }
            return FocusedTyping.mayUsePasteChord(accessory: accessory, menuBarAbsent: true) ? .missing : .unavailable
        }
        guard result == .success, let bar = axElement(value) else { return .unavailable }
        var children: CFTypeRef?
        guard AXUIElementCopyAttributeValue(bar, kAXChildrenAttribute as CFString, &children) == .success,
              let top = children as? [AXUIElement] else { return .unavailable }
        if FocusedTyping.mayUsePasteChord(accessory: accessory, menuBarAbsent: top.isEmpty) { return .missing }
        let editMenus = top.compactMap { node -> (AXUIElement, String)? in
            guard let title = attribute(node, kAXTitleAttribute), FocusedTyping.isEditMenu(title) else { return nil }
            return (node, title)
        }
        guard editMenus.count == 1, let (edit, editTitle) = editMenus.first else { return .unavailable }
        let deadline = ContinuousClock.now + .seconds(2)
        var queue = [edit]
        var paste: AXUIElement?
        var scanned = 0
        while let item = queue.popLast() {
            scanned += 1
            guard scanned <= 400, ContinuousClock.now < deadline,
                  let role = attribute(item, kAXRoleAttribute) else { return .unavailable }
            if role == kAXMenuItemRole {
                var shortcut: CFTypeRef?
                let status = AXUIElementCopyAttributeValue(item, kAXMenuItemCmdCharAttribute as CFString, &shortcut)
                if status == .success {
                    guard let key = shortcut as? String else { return .unavailable }
                    if key.lowercased() == "v" {
                        var raw: CFTypeRef?
                        guard AXUIElementCopyAttributeValue(item, kAXMenuItemCmdModifiersAttribute as CFString, &raw) == .success,
                              let modifiers = raw as? NSNumber else { return .unavailable }
                        if FocusedTyping.isPasteItem(edit: editTitle, title: attribute(item, kAXTitleAttribute),
                                                     identifier: attribute(item, kAXIdentifierAttribute), key: key,
                                                     modifiers: modifiers.intValue) {
                            guard paste == nil else { return .unavailable }
                            paste = item
                        }
                    }
                } else if status != .noValue && status != .attributeUnsupported { return .unavailable }
            }
            var children: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &children)
            if status == .success {
                guard let nodes = children as? [AXUIElement] else { return .unavailable }
                queue.append(contentsOf: nodes)
            } else if role != kAXMenuItemRole || (status != .noValue && status != .attributeUnsupported) {
                return .unavailable
            }
        }
        guard let paste else { return .unavailable }
        AXUIElementSetMessagingTimeout(paste, 0.3)
        return pasteEnabled(paste) ? .item(paste) : .unavailable
    }

    private static func pasteEnabled(_ item: AXUIElement) -> Bool {
        var enabled: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, kAXEnabledAttribute as CFString, &enabled) == .success
            && (enabled as? Bool) == true
    }

    private static func pasteChord(_ source: CGEventSource) -> [CGEvent]? {
        let keys: [(CGKeyCode, Bool, CGEventFlags)] = [(55, true, .maskCommand), (9, true, .maskCommand),
                                                      (9, false, .maskCommand), (55, false, [])]
        let events = keys.compactMap { code, down, flags -> CGEvent? in
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return nil }
            event.flags = flags
            return event
        }
        return events.count == keys.count ? events : nil
    }

    private static func idleTerminal(_ bundle: String?, pid: Int32) -> Bool {
        guard bundle == "com.apple.Terminal" else { return false }
        let target = NSAppleEventDescriptor(processIdentifier: pid)
        guard AEDeterminePermissionToAutomateTarget(target.aeDesc, AEEventClass(kAECoreSuite), AEEventID(kAEGetData), false) == noErr else { return false }
        func spec(_ type: OSType, _ form: OSType, _ key: NSAppleEventDescriptor, in parent: NSAppleEventDescriptor) -> NSAppleEventDescriptor? {
            let record = NSAppleEventDescriptor.record()
            record.setDescriptor(NSAppleEventDescriptor(typeCode: type), forKeyword: AEKeyword(keyAEDesiredClass))
            record.setDescriptor(NSAppleEventDescriptor(enumCode: form), forKeyword: AEKeyword(keyAEKeyForm))
            record.setDescriptor(key, forKeyword: AEKeyword(keyAEKeyData))
            record.setDescriptor(parent, forKeyword: AEKeyword(keyAEContainer))
            return record.coerce(toDescriptorType: DescType(typeObjectSpecifier))
        }
        guard let root = NSAppleEventDescriptor(descriptorType: DescType(typeNull), data: nil),
              let window = spec(OSType(cWindow), OSType(formAbsolutePosition), NSAppleEventDescriptor(int32: 1), in: root),
              let tab = spec(OSType(cProperty), OSType(formPropertyID), NSAppleEventDescriptor(typeCode: 0x74636E74), in: window),
              let busy = spec(OSType(cProperty), OSType(formPropertyID), NSAppleEventDescriptor(typeCode: 0x62757379), in: tab) else { return false }
        let event = NSAppleEventDescriptor(eventClass: AEEventClass(kAECoreSuite), eventID: AEEventID(kAEGetData), targetDescriptor: target,
                                           returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        event.setParam(busy, forKeyword: AEKeyword(keyDirectObject))
        let options = NSAppleEventDescriptor.SendOptions(rawValue: UInt(kAEWaitReply | kAENeverInteract | kAEDoNotPromptForUserConsent))
        guard let reply = try? event.sendEvent(options: options, timeout: 1),
              (reply.paramDescriptor(forKeyword: AEKeyword(keyErrorNumber))?.int32Value ?? 0) == 0,
              let value = reply.paramDescriptor(forKeyword: AEKeyword(keyDirectObject)) else { return false }
        return value.descriptorType == DescType(typeFalse) || (value.descriptorType == DescType(typeBoolean) && !value.booleanValue)
    }

    private static func typingValue(_ field: AXUIElement) -> String? {
        if let value = attribute(field, kAXValueAttribute) { return value }
        var count: CFTypeRef?
        guard AXUIElementCopyAttributeValue(field, kAXNumberOfCharactersAttribute as CFString, &count) == .success,
              let length = (count as? NSNumber)?.intValue, (0...65_536).contains(length) else { return nil }
        if length == 0 { return "" }
        var range = CFRange(location: 0, length: length)
        var value: CFTypeRef?
        guard let parameter = AXValueCreate(.cfRange, &range),
              AXUIElementCopyParameterizedAttributeValue(field, kAXStringForRangeParameterizedAttribute as CFString, parameter, &value) == .success,
              let text = value as? String, text.utf16.count == length else { return nil }
        return text
    }

    private static func typingSelection(_ field: AXUIElement) -> NSRange? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let value = axValue(raw) else { return nil }
        var range = CFRange()
        guard AXValueGetValue(value, .cfRange, &range), range.location >= 0, range.length >= 0 else { return nil }
        return NSRange(location: range.location, length: range.length)
    }

    struct TypingWindow { let id: Int; let frame: CGRect }

    static func focusedTypingWindow(pid: Int32, frame: CGRect?) -> TypingWindow? {
        guard let frame, !frame.isEmpty else { return nil }
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
        let matched = rows.compactMap { row -> TypingWindow? in
            guard row[kCGWindowOwnerPID] as? Int32 == pid, row[kCGWindowLayer] as? Int == 0,
                  let id = row[kCGWindowNumber] as? Int, let bounds = row[kCGWindowBounds] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds),
                  abs(rect.minX - frame.minX) < 2, abs(rect.minY - frame.minY) < 2,
                  abs(rect.width - frame.width) < 2, abs(rect.height - frame.height) < 2 else { return nil }
            return TypingWindow(id: id, frame: rect)
        }
        return matched.count == 1 ? matched[0] : nil
    }

    private static func typingCapture(_ driver: CuaConnection, session: String, pid: Int32, window: TypingWindow, field: CGRect) async -> CGImage? {
        guard CGPreflightScreenCaptureAccess(), window.frame.contains(field), !field.isEmpty,
              let result = try? await driver.callResult("get_window_state", arguments: [
                "pid": .number(Double(pid)), "window_id": .number(Double(window.id)), "session": .string(session),
                "include_screenshot": .bool(true), "include_accessibility_tree": .bool(false), "display_only": .bool(true),
                "max_image_dimension": .number(1600)
              ], timeout: 1.5),
              let bounds = result.structured["window_bounds"], bounds["x"]?.double == window.frame.minX,
              bounds["y"]?.double == window.frame.minY, bounds["width"]?.double == window.frame.width,
              bounds["height"]?.double == window.frame.height,
              let encoded = result.content.first(where: { $0["type"]?.string == "image" })?["data"]?.string,
              let data = Data(base64Encoded: encoded), let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let x = Double(image.width) / window.frame.width, y = Double(image.height) / window.frame.height
        return image.cropping(to: CGRect(x: (field.minX - window.frame.minX) * x, y: (field.minY - window.frame.minY) * y,
                                         width: field.width * x, height: field.height * y).integral)
    }

    private static func descendants(of element: AXUIElement, depth: Int) -> [AXUIElement] {
        var children: CFTypeRef?
        guard depth > 0, AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success,
              let list = children as? [AXUIElement] else { return [] }
        return list + list.flatMap { descendants(of: $0, depth: depth - 1) }
    }
}
