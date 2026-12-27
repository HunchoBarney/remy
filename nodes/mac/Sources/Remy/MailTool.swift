import Foundation

/// Mail through its AppleScript dictionary, in the background: the inbox,
/// a search, one message and its thread, and drafts. A draft is only made;
/// sending it asks the person first, with who it goes to and what it says.
/// Words someone said ride the script's arguments, never its source.
@MainActor
enum MailTool {
    static let names: Set<String> = ["mail_inbox", "mail_search", "mail_read", "mail_draft", "mail_reply", "mail_send"]
    private static let unit = "\u{1F}", record = "\u{1E}"

    static func run(_ tool: String, _ args: [String: JSONValue], _ integrations: AppIntegrations,
                    localContacts: ((String) async -> [ContactsLookup.Person])? = nil,
                    confirm: (_ question: String, _ send: String) -> NodeResult?) async -> NodeResult {
        let count = min(max(args["count"]?.integer ?? 10, 1), 25)
        switch tool {
        case "mail_inbox":
            return await list(integrations, [String(count), args["unread_only"]?.bool == true ? "true" : "false", ""], empty: "The inbox is empty.")
        case "mail_search":
            let query = args["query"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
            guard !query.isEmpty else { return .failed("Search for what?") }
            return await list(integrations, [String(count), "false", query], empty: "Nothing in the inbox matches “\(query)”.")
        case "mail_read":
            guard let id = args["id"]?.integer else { return .failed("Which message? Use an id from the inbox or a search.") }
            return await read(integrations, id)
        case "mail_draft":
            var to = args["to"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
            let subject = args["subject"]?.string ?? "", body = args["body"]?.string ?? ""
            guard !to.isEmpty else { return .failed("Who's the email to?") }
            if !to.contains("@") {
                switch await recipient(to, localContacts: localContacts) {
                case .address(let address): to = address
                case .ask(let question): return .failed(question)
                }
            }
            guard let id = await integrations.script(AppIntegrations.mailDraftScript, [subject, body, to]), Int(id) != nil else {
                return .failed(automationHint("Mail didn't make the draft"))
            }
            return NodeResult(text: "Drafted “\(subject)” to \(to) as draft \(id); it's open in Mail. Ask before sending it.")
        case "mail_reply":
            guard let id = args["id"]?.integer else { return .failed("Which message? Use an id from the inbox or a search.") }
            let body = args["body"]?.string ?? ""
            guard !body.isEmpty else { return .failed("What should the reply say?") }
            guard let draft = await integrations.script(replyScript, [String(id), body, args["reply_all"]?.bool == true ? "true" : "false"]),
                  Int(draft) != nil else {
                return .failed(automationHint("Mail didn't make the reply"))
            }
            guard let described = await describe(integrations, draft) else { return .failed("Mail made the reply but I can't read it back.") }
            return NodeResult(text: "Drafted a reply as draft \(draft): \(described). It's open in Mail. Ask before sending it.")
        default:
            guard let draft = args["draft_id"]?.integer.map(String.init) ?? args["draft_id"]?.string else { return .failed("Which draft?") }
            guard let whole = await integrations.script(describeScript, [draft]), let described = described(whole) else {
                return .failed("There's no open draft \(draft) in Mail any more.")
            }
            if let stop = confirm("Send the email \(described)?", "\(draft)|\(whole)") { return stop }
            let snapshot = FileManager.default.temporaryDirectory.appendingPathComponent("remy-mail-\(UUID().uuidString)")
            guard FileManager.default.createFile(atPath: snapshot.path, contents: Data(whole.utf8), attributes: [.posixPermissions: 0o600]) else {
                return .failed("Mail didn't send it; the draft is still open.")
            }
            defer { try? FileManager.default.removeItem(at: snapshot) }
            switch await integrations.script(sendScript, [draft, snapshot.path]) {
            case "sent": return NodeResult(text: "Sent the email \(described).")
            case "changed": return .failed("The draft changed after you approved it, so I didn't send it. Ask me again to send what's there now.")
            default: return .failed("Mail didn't send it; the draft is still open.")
            }
        }
    }

    static func emailContacts(_ name: String) async -> [ContactsLookup.Person] {
        await ContactsLookup.people(named: name, reachable: { person in
            person.emails.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        }) ?? []
    }

    private enum Recipient { case address(String), ask(String) }

    private static func recipient(_ name: String, localContacts: ((String) async -> [ContactsLookup.Person])?) async -> Recipient {
        let people = await (localContacts ?? emailContacts)(name)
        var matches: [String: (name: String, mailbox: String, domain: String)] = [:]
        for person in people {
            for email in person.emails {
                let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !address.isEmpty else { continue }
                let parts = address.split(separator: "@", omittingEmptySubsequences: false)
                guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty,
                      address.range(of: #"[\s\p{C}<>,;]"#, options: .regularExpression) == nil else {
                    return .ask("What's the full email address to use?")
                }
                matches[address] = (person.display, String(parts[0]), String(parts[1]))
            }
        }
        guard let address = matches.keys.first else {
            return .ask("I can't find an email address for \(name) in Contacts. What's their address?")
        }
        if matches.count == 1 { return .address(address) }
        let question = "I found more than one match. Which full email address should I use?"
        guard localContacts != nil, matches.count <= 3 else { return .ask(question) }
        let choices = matches.map { address, match in
            let others = matches.filter { $0.key != address && $0.value.domain == match.domain }
            let shared = others.values.map { $0.mailbox.commonPrefix(with: match.mailbox).count }.max()
            var hint = String(match.domain.prefix(80))
            if let shared, shared >= 12 {
                hint = "…\(match.mailbox.suffix(4)) at \(hint)"
            } else if let shared {
                let prefix = match.mailbox.prefix(shared + 1)
                let more = prefix.count < match.mailbox.count ? "…" : ""
                hint = "\(prefix)\(more) at \(hint)"
            }
            let who = match.name.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(60)
            return "\(who) (\(hint))"
        }
        guard Set(choices).count == choices.count else { return .ask(question) }
        return .ask("I found \(ContactsLookup.choices(choices.sorted())). Which full email address should I use?")
    }

    private static func automationHint(_ what: String) -> String {
        "\(what). If macOS asked whether Remy may control Mail, that needs a yes in System Settings → Privacy & Security → Automation."
    }

    /// Newest first: "id 4127: from Alex <alex@x.com>, “Dinner”, Tue, Nov 24 at 9:12 AM, unread".
    private static func list(_ integrations: AppIntegrations, _ arguments: [String], empty: String) async -> NodeResult {
        guard let output = await integrations.script(listScript, arguments) else { return .failed(automationHint("Mail didn't answer")) }
        if output == "no account" {
            return .failed("Apple Mail isn't signed in to an account, so there's no email there to read. Which app do you use for email?")
        }
        let now = Date()
        let rows = output.components(separatedBy: record).compactMap { row -> (id: String, from: String, subject: String, date: Date, read: Bool)? in
            let fields = row.components(separatedBy: unit)
            guard fields.count == 5, let offset = Double(fields[3]) else { return nil }
            return (fields[0], fields[1], fields[2], now.addingTimeInterval(offset), fields[4] == "true")
        }.sorted { $0.date > $1.date }
        guard !rows.isEmpty else { return NodeResult(text: empty) }
        if arguments[1] == "false", arguments[2].isEmpty, let newest = rows.first?.date, now.timeIntervalSince(newest) > 30 * 86_400 {
            return .failed("The newest email in Apple Mail is from \(newest.formatted(date: .abbreviated, time: .omitted)), so its account has stopped syncing. Open Mail and sign in again, or tell me which app you use for email.")
        }
        let count = Int(arguments[0]) ?? 10
        return NodeResult(text: rows.prefix(count).map { row in
            "id \(row.id): from \(row.from), “\(row.subject)”, \(CalendarTool.when(row.date, allDay: false))\(row.read ? "" : ", unread")"
        }.joined(separator: "; ") + ".")
    }

    private static func read(_ integrations: AppIntegrations, _ id: Int) async -> NodeResult {
        guard let output = await integrations.script(readScript, [String(id)]), !output.isEmpty else {
            return .failed("There's no message \(id) in the inbox.")
        }
        let parts = output.components(separatedBy: record)
        let fields = parts[0].components(separatedBy: unit)
        guard fields.count == 5, let offset = Double(fields[3]) else { return .failed("Mail returned that message in a form I can't read.") }
        let date = Date().addingTimeInterval(offset)
        var text = "From \(fields[0]) to \(fields[1]), “\(fields[2])”, \(CalendarTool.when(date, allDay: false)): \(newPart(of: fields[4]).prefix(3000))"
        let thread = parts.dropFirst().compactMap { row -> String? in
            let f = row.components(separatedBy: unit)
            guard f.count == 4, let offset = Double(f[2]) else { return nil }
            return "id \(f[0]) from \(f[1]), \(CalendarTool.when(Date().addingTimeInterval(offset), allDay: false)): \(newPart(of: f[3]).prefix(300))"
        }
        if !thread.isEmpty { text += " Earlier in this thread: " + thread.joined(separator: "; ") }
        return NodeResult(text: text)
    }

    /// The text a message adds, without the quoted message it replies to.
    static func newPart(of content: String) -> String {
        var kept: [Substring] = []
        for line in content.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix(">") || (trimmed.hasPrefix("On ") && trimmed.hasSuffix("wrote:")) { break }
            kept.append(line)
        }
        return kept.joined(separator: " ").split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// "to Alex <alex@x.com>, “Re: Dinner”, saying “I'll be there at 7”".
    private static func describe(_ integrations: AppIntegrations, _ draft: String) async -> String? {
        await integrations.script(describeScript, [draft]).flatMap(described)
    }

    /// The draft as he hears it, from one read of describeScript: To, Cc and Bcc, subject and the start of its words.
    private static func described(_ output: String) -> String? {
        let fields = output.components(separatedBy: unit)
        guard !output.isEmpty, fields.count >= 3 else { return nil }
        let said = newPart(of: fields[2])
        let files = fields.count > 6 ? fields[6].components(separatedBy: record).dropFirst().filter { !$0.isEmpty } : []
        let copied = [(3, "copying"), (4, "blind-copying"), (5, "from")].compactMap { index, how in
            fields.count > index && !fields[index].isEmpty ? ", \(how) \(fields[index])" : nil
        }.joined() + (files.isEmpty ? "" : ", attaching \(files.joined(separator: ", "))")
        return "to \(fields[0].isEmpty ? "nobody yet" : fields[0])\(copied), “\(fields[1])”, saying “\(said.prefix(160))\(said.count > 160 ? "…" : "")”"
    }

    /// argv: count, unread only, query. Rows of id, sender, subject, seconds from now, read.
    static let listScript = """
        on run argv
            set theCount to (item 2 of argv) as integer
            set unreadOnly to (item 3 of argv) is "true"
            set theQuery to item 4 of argv
            tell application id "com.apple.mail"
                if (count of (accounts whose enabled is true)) = 0 then return "no account"
                if theQuery is not "" then
                    set found to a reference to (messages of inbox whose subject contains theQuery or sender contains theQuery)
                else if unreadOnly then
                    set found to a reference to (messages of inbox whose read status is false)
                else
                    set n to count of messages of inbox
                    if n = 0 then return ""
                    if n > 60 then set n to 60
                    set found to a reference to (messages 1 thru n of inbox)
                end if
                set theIDs to id of found
                set theSenders to sender of found
                set theSubjects to subject of found
                set theDates to date received of found
                set theReads to read status of found
            end tell
            set now to current date
            set out to ""
            repeat with i from 1 to count of theIDs
                set out to out & (item i of theIDs) & (character id 31) & (item i of theSenders) & (character id 31) & (item i of theSubjects) & (character id 31) & ((item i of theDates) - now) & (character id 31) & (item i of theReads) & (character id 30)
            end repeat
            return out
        end run
        """

    /// argv: id. The message (sender, recipients, subject, seconds from now, content), marked read,
    /// then up to five other inbox messages with the same subject.
    static let readScript = """
        on run argv
            set theID to (item 2 of argv) as integer
            set now to current date
            tell application id "com.apple.mail"
                set found to (messages of inbox whose id is theID)
                if found is {} then return ""
                set m to item 1 of found
                set theSubject to subject of m
                set toList to {}
                repeat with r in to recipients of m
                    set end of toList to address of r
                end repeat
                set AppleScript's text item delimiters to ", "
                set out to (sender of m) & (character id 31) & (toList as text) & (character id 31) & theSubject & (character id 31) & ((date received of m) - now) & (character id 31) & (content of m)
                set read status of m to true
                set base to theSubject
                repeat while base starts with "Re: " or base starts with "Fwd: " or base starts with "RE: " or base starts with "Fw: "
                    set base to text ((offset of ": " in base) + 2) thru -1 of base
                end repeat
                if base is not "" then
                    set others to (messages of inbox whose subject contains base and id is not theID)
                    set k to 0
                    repeat with o in others
                        set k to k + 1
                        if k > 5 then exit repeat
                        set out to out & (character id 30) & (id of o) & (character id 31) & (sender of o) & (character id 31) & ((date received of o) - now) & (character id 31) & (content of o)
                    end repeat
                end if
                return out
            end tell
        end run
        """

    /// argv: message id, body, reply all. Opens the reply with the body above the quote; returns its draft id.
    static let replyScript = """
        on run argv
            set theID to (item 2 of argv) as integer
            set theBody to item 3 of argv
            set replyAll to (item 4 of argv) is "true"
            tell application id "com.apple.mail"
                set found to (messages of inbox whose id is theID)
                if found is {} then return ""
                if replyAll then
                    set r to reply (item 1 of found) with opening window and reply to all
                else
                    set r to reply (item 1 of found) with opening window
                end if
                delay 0.3
                set content of r to theBody
                activate
                return id of r as string
            end tell
        end run
        """

    /// argv: draft id. Recipients, subject and content of that open draft.
    /// The AppleScript handler both scripts read a draft with: To (names and addresses), subject, words, Cc, Bcc, From
    /// and the attachments (their count, then each file name, separated by character id 30), separated by character id 31, with every return as a linefeed so the text reads back the same through osascript.
    private static let describeHandler = """
        on described(o)
            tell application id "com.apple.mail"
                set people to {}
                repeat with r in to recipients of o
                    set theName to name of r
                    if theName is missing value or theName is "" then
                        set end of people to address of r
                    else
                        set end of people to theName & " <" & address of r & ">"
                    end if
                end repeat
                set copied to {}
                repeat with r in cc recipients of o
                    set end of copied to address of r
                end repeat
                set hidden to {}
                repeat with r in bcc recipients of o
                    set end of hidden to address of r
                end repeat
                set files to {}
                try
                    repeat with a in (every attachment of content of o)
                        set end of files to ((file name of a) as text)
                    end repeat
                end try
                set AppleScript's text item delimiters to (character id 30)
                set attached to ((count of files) as text) & (character id 30) & (files as text)
                set fromText to ""
                try
                    set fromText to (sender of o) as text
                end try
                set AppleScript's text item delimiters to ", "
                set whole to (people as text) & (character id 31) & (subject of o) & (character id 31) & (content of o) & (character id 31) & (copied as text) & (character id 31) & (hidden as text) & (character id 31) & fromText & (character id 31) & attached & (character id 31)
            end tell
            set AppleScript's text item delimiters to return
            set parts to text items of whole
            set AppleScript's text item delimiters to linefeed
            return parts as text
        end described

        """

    /// argv: draft id. The open draft as `described` reads it, or "" when there's none.
    static let describeScript = describeHandler + """
        on run argv
            set theID to (item 2 of argv) as integer
            tell application id "com.apple.mail"
                set found to (outgoing messages whose id is theID)
                if found is {} then return ""
                set o to item 1 of found
            end tell
            return my described(o)
        end run
        """

    /// argv: draft id, and a private file holding the draft as describeScript read it when he approved (a long body
    /// doesn't fit in argv). Sends that open draft only when it still reads exactly the same in this one run, else
    /// answers "changed".
    static let sendScript = describeHandler + """
        on run argv
            set theID to (item 2 of argv) as integer
            set approved to read (POSIX file (item 3 of argv)) as «class utf8»
            tell application id "com.apple.mail"
                set found to (outgoing messages whose id is theID)
                if found is {} then return ""
                set o to item 1 of found
            end tell
            considering case
                if my described(o) is not approved then return "changed"
            end considering
            tell application id "com.apple.mail"
                if send o then return "sent"
            end tell
            return ""
        end run
        """
}
