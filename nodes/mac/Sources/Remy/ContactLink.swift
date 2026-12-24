import Foundation

/// The links a press in Contacts can open. The Mac makes each one itself from a checked number, email or card, so the page
/// can't have anything else opened.
enum ContactLink {
    static func url(_ how: String, to: String?) -> URL? {
        switch how {
        case "settings": return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts")
        case "call": return number(to).flatMap { URL(string: "tel:" + $0) }
        case "facetime": return number(to).flatMap { URL(string: "facetime:" + $0) }
        case "facetime-audio": return number(to).flatMap { URL(string: "facetime-audio:" + $0) }
        case "message": return (number(to) ?? email(to)).flatMap { URL(string: "imessage:" + $0) }
        // Opens that card in the Contacts app, ready to edit.
        case "card": return card(to).flatMap { URL(string: "addressbook://" + $0 + "?edit") }
        default: return nil
        }
    }

    /// A card's identifier ends in ":ABPerson", which would read as a port as it is.
    private static func card(_ text: String?) -> String? {
        guard let text, text.wholeMatch(of: #/[A-Za-z0-9\-]{1,80}(:ABPerson)?/#) != nil else { return nil }
        return text.replacing(":", with: "%3A")
    }

    private static func number(_ text: String?) -> String? {
        text.flatMap { $0.wholeMatch(of: #/\+?[0-9]{3,15}/#) == nil ? nil : $0 }
    }

    private static func email(_ text: String?) -> String? {
        guard let text, text.utf8.count <= 254, text.wholeMatch(of: #/[A-Za-z0-9._%+'\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/#) != nil else { return nil }
        return text.addingPercentEncoding(withAllowedCharacters: .urlUserAllowed)
    }
}
