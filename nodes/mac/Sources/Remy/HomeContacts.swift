import Contacts
import Foundation

enum HomeContacts {
    struct Entry: Sendable {
        let id: String
        let name: String
        let organization: String
        let emails: [String]
        let phones: [String]
        let title: String
        /// The card's own word for each address and number ("mobile", "work").
        let labels: [String: String]

        var fields: [String: Any] {
            ["id": id, "name": name, "organization": organization, "emails": emails, "phones": phones, "title": title, "labels": labels]
        }
    }

    enum Result: Sendable {
        case ready([Entry])
        case denied
        case unavailable
    }

    enum Access: String {
        case ready, off, denied, restricted, unavailable
    }

    static func access(_ status: CNAuthorizationStatus = CNContactStore.authorizationStatus(for: .contacts)) -> Access {
        if status == .authorized { return .ready }
        if status == .notDetermined { return .off }
        if status == .denied { return .denied }
        if status == .restricted { return .restricted }
        return .unavailable
    }

    static var allowed: Bool { access() == .ready }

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
                    CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactJobTitleKey as CNKeyDescriptor,
                ]
                var entries: [Entry] = []
                try store.enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { person, _ in
                    var labels: [String: String] = [:]
                    for email in person.emailAddresses { labels[email.value as String] = email.label.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) } }
                    for phone in person.phoneNumbers { labels[phone.value.stringValue] = phone.label.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) } }
                    entries.append(Entry(id: person.identifier,
                                         name: CNContactFormatter.string(from: person, style: .fullName) ?? person.nickname,
                                         organization: person.organizationName,
                                         emails: person.emailAddresses.map { $0.value as String },
                                         phones: person.phoneNumbers.map { $0.value.stringValue },
                                         title: person.jobTitle, labels: labels))
                }
                return allowed ? .ready(entries) : .denied
            } catch {
                return allowed ? .unavailable : .denied
            }
        }.value
    }

    /// One card's small picture, for the person Home is showing.
    static func photo(_ id: String) async -> String? {
        await Task.detached(priority: .userInitiated) { () -> String? in
            guard allowed, let person = try? CNContactStore().unifiedContact(withIdentifier: id, keysToFetch: [CNContactThumbnailImageDataKey as CNKeyDescriptor]),
                  let picture = person.thumbnailImageData, picture.count <= 512_000 else { return nil }
            return "data:image/jpeg;base64," + picture.base64EncodedString()
        }.value
    }

    /// His last texts with one card's numbers and emails, or with one handle. Empty without Full Disk Access.
    static func messages(contact: String?, handle: String?) async -> [[String: Any]] {
        let found = await Task.detached(priority: .userInitiated) { () -> [MessagesReadback.Text] in
            var handles = [handle].compactMap { $0 }
            if let contact {
                guard allowed, let person = try? CNContactStore().unifiedContact(withIdentifier: contact, keysToFetch: [
                    CNContactEmailAddressesKey as CNKeyDescriptor, CNContactPhoneNumbersKey as CNKeyDescriptor,
                ]) else { return [] }
                handles = person.phoneNumbers.map { $0.value.stringValue } + person.emailAddresses.map { $0.value as String }
            }
            return (try? MessagesReadback.messages.latest(with: handles.map(MessagesTool.participantHandle))) ?? []
        }.value
        return found.map(\.fields)
    }
}
