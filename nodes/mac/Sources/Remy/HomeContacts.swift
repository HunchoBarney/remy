import Contacts
import Foundation

enum HomeContacts {
    struct Entry: Sendable {
        let id: String
        let name: String
        let organization: String
        let emails: [String]
        let phones: [String]

        var fields: [String: Any] {
            ["id": id, "name": name, "organization": organization, "emails": emails, "phones": phones]
        }
    }

    enum Result: Sendable {
        case ready([Entry])
        case denied
        case unavailable
    }

    static var allowed: Bool {
        CNContactStore.authorizationStatus(for: .contacts) == .authorized
    }

    static func read(requestAccess: Bool) async -> Result {
        await Task.detached(priority: .userInitiated) { () -> Result in
            let store = CNContactStore()
            do {
                if requestAccess && CNContactStore.authorizationStatus(for: .contacts) == .notDetermined {
                    guard try await store.requestAccess(for: .contacts) else { return .denied }
                }
                guard allowed else { return .denied }
                let keys: [CNKeyDescriptor] = [
                    CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
                    CNContactIdentifierKey as CNKeyDescriptor, CNContactNicknameKey as CNKeyDescriptor,
                    CNContactOrganizationNameKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor,
                    CNContactPhoneNumbersKey as CNKeyDescriptor,
                ]
                var entries: [Entry] = []
                try store.enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { person, _ in
                    entries.append(Entry(id: person.identifier,
                                         name: CNContactFormatter.string(from: person, style: .fullName) ?? person.nickname,
                                         organization: person.organizationName,
                                         emails: person.emailAddresses.map { $0.value as String },
                                         phones: person.phoneNumbers.map { $0.value.stringValue }))
                }
                return allowed ? .ready(entries) : .denied
            } catch {
                return allowed ? .unavailable : .denied
            }
        }.value
    }
}
