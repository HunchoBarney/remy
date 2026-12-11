import Foundation
import Security
import Testing
@testable import Remy

/// KAR-419: a Mac signed in once stays signed in. Only the brain saying this install is unknown, moved or unbound asks
/// for an invite code; a Keychain or network that can't answer right now never does.
@MainActor @Suite(.serialized)
struct StaySignedInTests {
    private final class Count {
        var value = 0
    }

    private final class FakeKeychain {
        var items: [String: String] = [:]
        var unreadable = false
        var saves = true
        func lookup(_ account: String) -> Keychain.Lookup {
            if unreadable { return .unreadable }
            return items[account].map { .found($0) } ?? .missing
        }
    }

    @Test func relaunchReusesTheSavedTokenWithoutRegistering() async throws {
        let keychain = FakeKeychain()
        let minted = Count()
        let register: @MainActor () async throws -> String = {
            try await Services.register(mint: { minted.value += 1; return "token-\(minted.value)" }, save: { keychain.items["install-token"] = $0; return keychain.saves },
                                        stored: { keychain.lookup("install-token") })
        }
        let first = try await Services.installToken(stored: { keychain.lookup("install-token") }, register: register)
        let relaunched = try await Services.installToken(stored: { keychain.lookup("install-token") }, register: register)
        #expect(first == "token-1")
        #expect(relaunched == first)
        #expect(minted.value == 1)
    }

    @Test func aKeychainThatCantAnswerKeepsTheSignInInsteadOfReplacingIt() async {
        let keychain = FakeKeychain()
        keychain.items["install-token"] = "signed-in"
        keychain.unreadable = true
        let registered = Count()
        let register: @MainActor () async throws -> String = { registered.value += 1; return "replacement" }
        var refused = false
        do { _ = try await Services.installToken(stored: { keychain.lookup("install-token") }, register: register) } catch { refused = error is VoiceError }
        #expect(refused)
        #expect(registered.value == 0)
        keychain.unreadable = false
        let after = try? await Services.installToken(stored: { keychain.lookup("install-token") }, register: register)
        #expect(after == "signed-in")
        #expect(registered.value == 0)
    }

    @Test func aTokenThatWasntSavedIsNeverUsed() async {
        var refused = false
        do { _ = try await Services.register(mint: { "fresh" }, save: { _ in false }, stored: { .missing }) } catch { refused = error is VoiceError }
        #expect(refused)
        refused = false
        do { _ = try await Services.register(mint: { "fresh" }, save: { _ in false }, stored: { .unreadable }) } catch { refused = error is VoiceError }
        #expect(refused)
        let saved = try? await Services.register(mint: { "fresh" }, save: { _ in true }, stored: { .missing })
        #expect(saved == "fresh")
    }

    /// Security on remy#378: registering only ever creates the item. A sign-in another writer saved while this one was
    /// minting is kept and used, never overwritten by the new token.
    @Test func registeringNeverOverwritesASavedSignIn() async throws {
        let keychain = FakeKeychain()
        let createOnly: @MainActor (String) -> Bool = { token in
            guard keychain.items["install-token"] == nil else { return false }
            keychain.items["install-token"] = token
            return true
        }
        let token = try await Services.register(mint: { keychain.items["install-token"] = "signed-in"; return "fresh" }, save: createOnly,
                                                stored: { keychain.lookup("install-token") })
        #expect(token == "signed-in")
        #expect(keychain.items["install-token"] == "signed-in")
    }

    /// Security on remy#378: an item the Keychain hands back but that holds nothing usable (empty, not UTF-8) is still
    /// this Mac's sign-in slot. It must not count as missing, or launch would mint a new install and sign the Mac out.
    @Test func anItemThatIsThereButUnusableNeverStartsANewInstall() async {
        for data in [Data(), Data([0xFF, 0xFE, 0xC3]), nil] as [Data?] {
            let registered = Count()
            let register: @MainActor () async throws -> String = { registered.value += 1; return "replacement" }
            var refused = false
            do { _ = try await Services.installToken(stored: { Keychain.lookup(status: errSecSuccess, data: data) }, register: register) }
            catch { refused = error is VoiceError }
            #expect(refused, "\(String(describing: data))")
            #expect(registered.value == 0, "\(String(describing: data))")
        }
        let registered = Count()
        let register: @MainActor () async throws -> String = { registered.value += 1; return "replacement" }
        var refused = false
        do { _ = try await Services.installToken(stored: { Keychain.toolLookup(exit: 0, output: Data("\n".utf8)) }, register: register) }
        catch { refused = error is VoiceError }
        #expect(refused)
        #expect(registered.value == 0)
    }

    @Test func callersAtLaunchShareOneRegistration() async throws {
        let minted = Count()
        let register: @MainActor () async throws -> String = {
            minted.value += 1
            try await Task.sleep(for: .milliseconds(50))
            return "token-\(minted.value)"
        }
        let link = Task { @MainActor in try await Services.installToken(stored: { .missing }, register: register) }
        let voice = Task { @MainActor in try await Services.installToken(stored: { .missing }, register: register) }
        let tokens = [try await link.value, try await voice.value]
        #expect(tokens[0] == tokens[1])
        #expect(minted.value == 1)
    }

    @Test func onlyNotFoundMeansMissing() {
        #expect(Keychain.lookup(status: errSecSuccess, data: Data("t".utf8)) == .found("t"))
        #expect(Keychain.lookup(status: errSecSuccess, data: nil) == .unreadable)
        #expect(Keychain.lookup(status: errSecSuccess, data: Data()) == .unreadable)
        #expect(Keychain.lookup(status: errSecSuccess, data: Data([0xFF, 0xFE])) == .unreadable)
        #expect(Keychain.lookup(status: errSecItemNotFound, data: nil) == .missing)
        for status in [errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled, errSecNotAvailable, errSecMissingEntitlement] {
            #expect(Keychain.lookup(status: status, data: nil) == .unreadable, "\(status)")
        }
        #expect(Keychain.toolLookup(exit: 0, output: Data("t\n".utf8)) == .found("t"))
        #expect(Keychain.toolLookup(exit: 0, output: Data("\n".utf8)) == .unreadable)
        #expect(Keychain.toolLookup(exit: 44, output: Data()) == .missing)
        for exit in [nil, 1, 36, 51, 128] as [Int32?] {
            #expect(Keychain.toolLookup(exit: exit, output: Data()) == .unreadable, "\(String(describing: exit))")
        }
    }

    @Test func aBrainRestartOrDroppedNetworkNeverAsksForSignIn() {
        for status in [500, 502, 503, 429, 0] {
            let account = Account.accountStatus(status, reply: ["error": "unavailable"])
            #expect(account == .unknown, "\(status)")
            #expect(account.signInMessage == nil, "\(status)")
        }
        #expect(Account.accountStatus(200, reply: [:]).signInMessage == nil)
        #expect(Account.accountStatus(401, reply: ["error": "unknown_install"]).signInMessage != nil)
        #expect(Account.accountStatus(404, reply: ["error": "no_account"]).signInMessage != nil)
        #expect(Account.accountStatus(410, reply: ["error": "moved"]).signInMessage != nil)
    }
}
