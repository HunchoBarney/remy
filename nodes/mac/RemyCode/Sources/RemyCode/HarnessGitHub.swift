import Foundation

/// The person's GitHub connection, on its way through to the helper. Nothing
/// here keeps or writes down a token.
extension HarnessSessions {
    static let handLimit: Duration = .seconds(30)

    func follow(_ update: GitHubUpdate) async {
        guard !closed else { return }
        switch update {
        case .account(let account): await show(account)
        case .changed(let repository, let number, let head):
            guard let helper = await running, let host = host(of: repository) else { return }
            try? await helper.githubChanged(host: host, repository: repository, number: number, head: head)
        case .reconnected:
            guard let helper = await running else { return }
            for remote in remotes { try? await helper.githubChanged(host: remote.host, repository: remote.repository, number: nil, head: nil) }
        }
    }

    /// The helper if one is up. News about GitHub never starts one.
    private var running: CodeHelper? {
        get async {
            guard let current, await current.isOpen, await current.harness else { return nil }
            return current
        }
    }

    private var remotes: [(host: String, repository: String)] {
        snapshot.folders.compactMap { $0.project?.remote.map { ($0.host, "\($0.owner)/\($0.name)") } }
    }

    private func host(of repository: String) -> String? {
        remotes.first { $0.repository.lowercased() == repository.lowercased() }?.host
    }

    func followGitHub(on helper: CodeHelper) async {
        guard let github else { return }
        await show(await github.status())
        for remote in remotes { try? await helper.githubChanged(host: remote.host, repository: remote.repository, number: nil, head: nil) }
    }

    /// Signed out, the helper forgets every token at once.
    private func show(_ account: GitHubAccount) async {
        if account != snapshot.github {
            snapshot.github = account
            publish()
        }
        guard account.state == .signedOut else { return }
        signOuts += 1
        let given = handed.keys
        handed.removeAll()
        guard let helper = await running else { return }
        for key in given {
            let parts = key.split(separator: " ").map(String.init)
            try? await helper.forgetToken(host: parts[0], repository: parts[1])
        }
    }

    /// Fetches one token and passes it on, or says why there is none. Askers
    /// for the same repository meanwhile share the one fetch.
    @discardableResult
    func hand(_ request: GitHubTokenRequest) async -> Bool {
        guard !request.repository.contains(" "), !request.host.contains(" "), let helper = await running else { return false }
        let key = "\(request.host) \(request.repository)"
        if let under = handing[key] { return await under.value }
        let task = Task { [github, signOuts] in
            var result = await Self.fetch(request, from: github)
            if signOuts != self.signOuts { result = .failure(GitHubTokenRefusal(error: "signed_out", detail: "Connect GitHub first.")) }
            guard (try? await helper.give(result, host: request.host, repository: request.repository)) != nil else { return false }
            if signOuts != self.signOuts {
                try? await helper.forgetToken(host: request.host, repository: request.repository)
                return false
            }
            if case .failure(let refusal) = result {
                handed[key] = nil
                if snapshot.github.state == .connected, let detail = refusal.detail {
                    snapshot.github = GitHubAccount(state: .connected, login: snapshot.github.login, detail: detail)
                    publish()
                }
                return false
            }
            handed[key] = .now
            return true
        }
        handing[key] = task
        defer { handing[key] = nil }
        return await task.value
    }

    private static func fetch(_ request: GitHubTokenRequest, from github: (any GitHubTokens)?) async -> Result<GitHubToken, GitHubTokenRefusal> {
        guard let github else { return .failure(GitHubTokenRefusal(error: "unavailable", detail: "GitHub isn’t available in this version of Remy.")) }
        return await withTaskGroup(of: Result<GitHubToken, GitHubTokenRefusal>.self) { group in
            group.addTask {
                do {
                    let token = try await github.token(for: request)
                    // A token goes only to the host and repository it was asked for.
                    guard token.host == request.host, token.repository.lowercased() == request.repository.lowercased(), !token.token.isEmpty
                    else { return .failure(GitHubTokenRefusal(error: "mismatch", detail: "GitHub access came back for another repository.")) }
                    return .success(token)
                } catch let refusal as GitHubTokenRefusal {
                    return .failure(refusal)
                } catch {
                    return .failure(GitHubTokenRefusal(error: "unavailable", detail: "Remy couldn’t reach GitHub. Try again."))
                }
            }
            group.addTask {
                try? await Task.sleep(for: handLimit)
                return .failure(GitHubTokenRefusal(error: "timeout", detail: "Remy couldn’t reach GitHub in time. Try again."))
            }
            defer { group.cancelAll() }
            return await group.next() ?? .failure(GitHubTokenRefusal(error: "unavailable", detail: "Remy couldn’t reach GitHub. Try again."))
        }
    }

    /// Runs a GitHub request with a command id, and once more after handing
    /// over a token when the helper had none it could use. The refused try did
    /// nothing, so the new one gets its own command id.
    func withGitHub<T: Sendable>(_ id: String, _ body: @escaping @Sendable (CodeHelper, String) async throws -> T,
                                 while wanted: () -> Bool = { true }) async throws -> T {
        do { return try await once(body, while: wanted) } catch let error as HelperError where error.code == "authRequired" && error.reason == "github" {
            let refusal = CodeRefusal(error.detail ?? "Connect GitHub first.")
            guard let folder = position(id).map({ snapshot.threads[$0].folderId }),
                  let remote = snapshot.folders.first(where: { $0.id == folder })?.project?.remote else { throw refusal }
            let request = GitHubTokenRequest(host: remote.host, repository: "\(remote.owner)/\(remote.name)", reason: .missing, needs: nil)
            // The helper's own `github.needed` may have been answered already.
            let fresh = handed["\(request.host) \(request.repository)"].map { ContinuousClock.now - $0 < .seconds(10) } ?? false
            if !fresh { guard await hand(request) else { throw snapshot.github.detail.map(CodeRefusal.init) ?? refusal } }
            return try await once(body, while: wanted)
        }
    }

    func once<T: Sendable>(_ body: @escaping @Sendable (CodeHelper, String) async throws -> T,
                           commandId: String = UUID().uuidString, while wanted: () -> Bool = { true }) async throws -> T {
        return try await act({ try await body($0, commandId) }, while: wanted)
    }

    /// The id is the one the page showed, never the current one: another app's warning may have taken its place.
    func gitHubRemoved(_ warning: String) async throws {
        guard let github, snapshot.github.unconfirmed == true else { throw CodeRefusal("GitHub has nothing left to confirm.") }
        do { await show(try await github.removed(warning)) } catch {
            throw CodeRefusal((error as? GitHubTokenRefusal)?.detail ?? "Remy couldn’t reach GitHub. Try again.")
        }
    }

    func connectGitHub() async throws {
        guard let github else { throw CodeRefusal("GitHub isn’t available in this version of Remy.") }
        let page: URL
        do { page = try await github.connect() } catch {
            throw CodeRefusal((error as? GitHubTokenRefusal)?.detail ?? "Remy couldn’t open GitHub’s sign-in. Try again.")
        }
        guard page.scheme == "https", page.host?.isEmpty == false, page.user == nil
        else { throw CodeRefusal("Remy couldn’t open GitHub’s sign-in. Try again.") }
        guard !closed else { throw CodeError.stale }
        await open(page)
    }
}
