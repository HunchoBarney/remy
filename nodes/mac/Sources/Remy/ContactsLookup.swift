import Contacts
import Foundation

/// The person's contacts by spoken name or nickname, for "message the
/// Biggest K" or "email Sam". The first use asks macOS for Contacts access.
enum ContactsLookup {
    struct Person: Sendable { let display: String; let names: [String]; let phones: [String]; let emails: [String] }

    /// The contacts whose name or nickname is the one asked for; failing
    /// that, the ones close to it. Nil when Remy may not read Contacts.
    static func people(named name: String) async -> [Person]? {
        await Task.detached { () -> [Person]? in
            let store = CNContactStore()
            switch CNContactStore.authorizationStatus(for: .contacts) {
            case .authorized: break
            case .notDetermined: guard (try? await store.requestAccess(for: .contacts)) == true else { return nil }
            default: return nil
            }
            let keys = [CNContactGivenNameKey, CNContactFamilyNameKey, CNContactNicknameKey, CNContactOrganizationNameKey,
                        CNContactPhoneNumbersKey, CNContactEmailAddressesKey] as [CNKeyDescriptor]
            var all: [Person] = []
            try? store.enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { contact, _ in
                let full = [contact.givenName, contact.familyName].filter { !$0.isEmpty }.joined(separator: " ")
                let names = [full, contact.nickname, full.isEmpty ? contact.organizationName : ""].filter { !$0.isEmpty }
                guard let display = names.first else { return }
                all.append(Person(display: display, names: names, phones: contact.phoneNumbers.map { $0.value.stringValue },
                                  emails: contact.emailAddresses.map { String($0.value) }))
            }
            let exact = all.filter { $0.names.contains { sameName($0, name) } }
            return exact.isEmpty ? all.filter { $0.names.contains { closeName($0, name) } } : exact
        }.value
    }

    /// "A", "A or B", "A, B or C".
    static func choices(_ names: [String]) -> String {
        let shown = Array(names.prefix(3))
        return shown.count == 1 ? shown[0] : shown.dropLast().joined(separator: ", ") + " or " + shown.last!
    }

    /// A name's words, ignoring case, accents, punctuation and a leading "the".
    static func words(_ text: String) -> [String] {
        let words = text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
            .components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        return words.first == "the" && words.count > 1 ? Array(words.dropFirst()) : words
    }

    static func sameName(_ a: String, _ b: String) -> Bool {
        let x = words(a), y = words(b)
        return !y.isEmpty && x == y
    }

    /// Each word of the shorter name starts a word of the longer one, in order: "Big K" fits "The Biggest K".
    static func closeName(_ a: String, _ b: String) -> Bool {
        let x = words(a), y = words(b)
        guard !x.isEmpty, !y.isEmpty else { return false }
        let (short, long) = x.count <= y.count ? (x, y) : (y, x)
        var rest = long[...]
        for word in short {
            guard let index = rest.firstIndex(where: { $0.hasPrefix(word) }) else { return false }
            rest = rest[rest.index(after: index)...]
        }
        return true
    }
}
