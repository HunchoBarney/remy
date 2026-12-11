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
            try await Services.register(mint: { minted.value += 1; return "token-\(minted.value)" }, save: { keychain.items["install-token"] = $0; return keychain.saves })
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
        do { _ = try await Services.register(mint: { "fresh" }, save: { _ in false }) } catch { refused = error is VoiceError }
        #expect(refused)
        let saved = try? await Services.register(mint: { "fresh" }, save: { _ in true })
        #expect(saved == "fresh")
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
        #expect(Keychain.lookup(status: errSecSuccess, data: nil) == .missing)
        #expect(Keychain.lookup(status: errSecItemNotFound, data: nil) == .missing)
        for status in [errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled, errSecNotAvailable, errSecMissingEntitlement] {
            #expect(Keychain.lookup(status: status, data: nil) == .unreadable, "\(status)")
        }
        #expect(Keychain.toolLookup(exit: 0, output: Data("t\n".utf8)) == .found("t"))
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
