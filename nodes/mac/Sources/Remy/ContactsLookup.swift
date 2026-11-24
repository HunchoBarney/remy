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
            guard let store = await Self.store() else { return nil }
            let keys: [CNKeyDescriptor] = nameKeys + [CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor]
            var all: [Person] = []
            try? store.enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { contact, _ in
                let names = Self.names(of: contact)
                guard let display = names.first else { return }
                all.append(Person(display: display, names: names, phones: contact.phoneNumbers.map { $0.value.stringValue },
                                  emails: contact.emailAddresses.map { String($0.value) }))
            }
            let exact = all.filter { $0.names.contains { sameName($0, name) } }
            return exact.isEmpty ? all.filter { $0.names.contains { closeName($0, name) } } : exact
        }.value
    }

    /// The names of the contact with this phone number or email, for a chat
    /// Messages titles with the contact's name. Empty when Remy may not read Contacts.
    static func names(reaching handle: String) async -> [String] {
        await Task.detached { () -> [String] in
            guard let store = await Self.store() else { return [] }
            let predicate = handle.contains("@") ? CNContact.predicateForContacts(matchingEmailAddress: handle)
                : CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: handle))
            return ((try? store.unifiedContacts(matching: predicate, keysToFetch: nameKeys)) ?? []).flatMap(names(of:))
        }.value
    }

    private static let nameKeys = [CNContactGivenNameKey, CNContactFamilyNameKey, CNContactNicknameKey, CNContactOrganizationNameKey] as [CNKeyDescriptor]

    private static func store() async -> CNContactStore? {
        let store = CNContactStore()
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized: return store
        case .notDetermined: return (try? await store.requestAccess(for: .contacts)) == true ? store : nil
        default: return nil
        }
    }

    private static func names(of contact: CNContact) -> [String] {
        let full = [contact.givenName, contact.familyName].filter { !$0.isEmpty }.joined(separator: " ")
        return [full, contact.nickname, full.isEmpty ? contact.organizationName : ""].filter { !$0.isEmpty }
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
        let starts = { (short: [String], long: [String]) -> Bool in
            var rest = long[...]
            for word in short {
                guard let index = rest.firstIndex(where: { $0.hasPrefix(word) }) else { return false }
                rest = rest[rest.index(after: index)...]
            }
            return true
        }
        return x.count <= y.count && starts(x, y) || y.count <= x.count && starts(y, x)
    }
}
