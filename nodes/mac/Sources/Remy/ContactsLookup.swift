import Contacts
import Foundation
import Synchronization

/// The person's contacts by spoken name or nickname, for "message the
/// Biggest K" or "email Sam". The first use asks macOS for Contacts access.
enum ContactsLookup {
    struct Person: Sendable { let display: String; let names: [String]; let phones: [String]; let emails: [String] }

    /// The contacts whose name or nickname is the one asked for; failing
    /// that, the ones close to it; failing that, the ones whose name sounds
    /// like what speech recognition heard (`likely`), with the chats in
    /// `recent` (Messages' list, newest first) breaking ties. Only contacts
    /// `reachable` keeps are considered, so a better-sounding contact with no
    /// number or email never hides one that has them. Nil when Remy may not
    /// read Contacts.
    /// Reading every contact takes about 1.5 s on his Mac (224 contacts, KAR-353), so a request
    /// reuses the last read for `fresh`, and reads again only when that read finds nobody.
    static func people(named name: String, recent: [String] = [], reachable: @escaping @Sendable (Person) -> Bool = { _ in true }) async -> [Person]? {
        await search { match(name, among: $0, recent: recent, reachable: reachable) }
    }

    static func search(_ matches: @escaping @Sendable ([Person]) -> [Person]) async -> [Person]? {
        _ = watchForChanges
        if CNContactStore.authorizationStatus(for: .contacts) == .authorized,
           let kept = everyone.withLock({ $0 }), ContinuousClock.now - kept.at < fresh {
            let found = matches(kept.people)
            if !found.isEmpty { return found }
        }
        return await Task.detached { () -> [Person]? in
            let started = generation.withLock { $0 }
            guard let store = await Self.store() else {
                everyone.withLock { $0 = nil }
                return nil
            }
            let keys: [CNKeyDescriptor] = nameKeys + [CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor]
            var all: [Person] = []
            do {
                try store.enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { contact, _ in
                    let names = Self.names(of: contact)
                    guard let display = names.first else { return }
                    all.append(Person(display: display, names: names, phones: contact.phoneNumbers.map { $0.value.stringValue },
                                      emails: contact.emailAddresses.map { String($0.value) }))
                }
            } catch { return nil }
            let current = generation.withLock { generation in
                guard generation == started else { return false }
                everyone.withLock { $0 = (.now, all) }
                return true
            }
            return current ? matches(all) : nil
        }.value
    }

    private static let fresh: Duration = .seconds(120)
    private static let everyone = Mutex<(at: ContinuousClock.Instant, people: [Person])?>(nil)
    /// Bumped whenever Contacts changes, so a read that began before the change never replaces the newer state.
    private static let generation = Mutex(0)
    /// Drops the kept read when Contacts changes, set up on first use.
    private static let watchForChanges: Void = {
        NotificationCenter.default.addObserver(forName: .CNContactStoreDidChange, object: nil, queue: nil) { _ in
            generation.withLock { $0 += 1 }
            everyone.withLock { $0 = nil }
        }
    }()

    /// Of the contacts `reachable` keeps, the ones with exactly that name or
    /// nickname; failing that, the close ones; failing that, the likely ones
    /// by sound.
    static func match(_ name: String, among all: [Person], recent: [String], shortlist: Bool = true, reachable: (Person) -> Bool = { _ in true }) -> [Person] {
        let people = all.filter(reachable)
        let exact = people.filter { $0.names.contains { sameName($0, name) } }
        if !exact.isEmpty { return exact }
        let close = people.filter { $0.names.contains { closeName($0, name) } }
        return close.isEmpty ? likely(name, among: people, recent: recent, shortlist: shortlist) : close
    }

    /// The contacts a misheard name most likely means: one when it clearly
    /// wins, the best two or three when they're too close to call, none when
    /// nothing sounds like it. "Jascar and Lolly" is Jaskarn Lally, "Iknoor"
    /// is Eknoor.
    static func likely(_ spoken: String, among people: [Person], recent: [String], shortlist: Bool = true) -> [Person] {
        let scored = people.map { person -> (person: Person, score: Double) in
            var score = person.names.map { likeness(spoken, $0) }.max() ?? 0
            if let index = recent.prefix(20).firstIndex(where: { title in person.names.contains { sameName($0, title) } }) {
                score += 0.08 * (1 - Double(index) / 20)
            }
            return (person, score)
        }.filter { $0.score >= 0.8 }.sorted { $0.score > $1.score }
        if !shortlist { return scored.map(\.person) }
        guard let top = scored.first else { return [] }
        if top.score >= 0.88, scored.count == 1 || top.score - scored[1].score >= 0.06 { return [top.person] }
        return scored.prefix(3).map(\.person)
    }

    /// How alike a heard name and a contact's name sound, 0 to 1: the best of
    /// their letters and their sounds (`sound`) by Jaro-Winkler, less for
    /// names of different lengths ("Jason" isn't "Jaskarn"), over the
    /// whole name with its spaces gone ("Ek Noor" is "Eknoor") and over its
    /// first words alone when he said fewer words than the name has.
    static func likeness(_ spoken: String, _ name: String) -> Double {
        let said = words(spoken).filter { $0 != "and" }, named = words(name)
        guard !said.isEmpty, !named.isEmpty else { return 0 }
        func score(_ a: String, _ b: String) -> Double {
            let lengths = Double(min(a.count, b.count)) / Double(max(a.count, b.count))
            return max(jaroWinkler(a, b), jaroWinkler(sound(a), sound(b))) * pow(lengths, 0.25)
        }
        let heard = said.joined()
        var best = score(heard, named.joined())
        if said.count < named.count { best = max(best, score(heard, named.prefix(said.count).joined())) }
        return best
    }

    /// A rough sound of a word: letters that sound alike written one way,
    /// every run of vowels as one "a", no silent h and no doubled letters.
    static func sound(_ word: String) -> String {
        var text = word.lowercased()
        for (from, to) in [("ph", "f"), ("ck", "k"), ("qu", "kw"), ("q", "k"), ("x", "ks"), ("c", "k"), ("z", "s"), ("w", "v"), ("y", "i"), ("h", "")] {
            text = text.replacingOccurrences(of: from, with: to)
        }
        var out = ""
        for character in text {
            let letter: Character = "aeiou".contains(character) ? "a" : character
            if out.last != letter { out.append(letter) }
        }
        return out
    }

    static func jaroWinkler(_ a: String, _ b: String) -> Double {
        let x = Array(a), y = Array(b)
        guard !x.isEmpty, !y.isEmpty else { return x.isEmpty && y.isEmpty ? 1 : 0 }
        let reach = max(0, max(x.count, y.count) / 2 - 1)
        var xMatched = [Bool](repeating: false, count: x.count), yMatched = [Bool](repeating: false, count: y.count)
        var matches = 0
        for i in x.indices {
            let low = max(0, i - reach), high = min(y.count, i + reach + 1)
            guard low < high else { break }
            for j in low..<high where !yMatched[j] && x[i] == y[j] {
                xMatched[i] = true
                yMatched[j] = true
                matches += 1
                break
            }
        }
        guard matches > 0 else { return 0 }
        let xs = x.indices.filter { xMatched[$0] }.map { x[$0] }, ys = y.indices.filter { yMatched[$0] }.map { y[$0] }
        let transpositions = Double(zip(xs, ys).filter { $0 != $1 }.count) / 2
        let m = Double(matches)
        let jaro = (m / Double(x.count) + m / Double(y.count) + (m - transpositions) / m) / 3
        let prefix = Double(zip(x, y).prefix(4).prefix { $0 == $1 }.count)
        return jaro + prefix * 0.1 * (1 - jaro)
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
        guard let last = shown.last else { return "" }
        return shown.count == 1 ? last : shown.dropLast().joined(separator: ", ") + " or " + last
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
