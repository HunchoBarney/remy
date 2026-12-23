import Foundation

/// The Brain's coding work on this account's helper (HARNESS.md, "The Brain's runs").
extension HarnessSessions {
    /// What the helper was last told of the link, so it is told again only when something changed.
    struct Told: Equatable {
        let link: String
        let projects: [String]
        let terms: BrainRunner.Terms
    }

    /// The most of a frame that goes in one line to the helper: twice as long once it is quoted, it still fits.
    static let partLimit = 400_000
    /// A helper that ran this long hadn't failed to start.
    static let settledAfter: Duration = .seconds(300)

    func hear(_ news: BrainRunner.News) async {
        switch news {
        case .up(let link):
            brainLink = link
            await takeWork()
        case .down:
            brainLink = nil
            told = nil
            returning?.cancel()
            returning = nil
            if let current { try? await current.leaveBrain() }
        case .frame(let text):
            // While a helper that failed is waited for, the Brain keeps this and says it again to the next one.
            guard brainLink != nil, returning == nil, let helper = await takeWork() else { return }
            do { try await helper.pass(text) } catch {
                // Part of it may be there, which only another hello clears.
                told = nil
                comeBack()
            }
        }
    }

    /// A helper that knows of the link, started if there is none. Nil when that failed, and then it is tried again.
    @discardableResult
    func takeWork() async -> CodeHelper? {
        guard brainLink != nil, !closed, !kept else { return nil }
        do {
            let helper = try await engine()
            try await tellLink(helper)
            return helper
        } catch {
            comeBack()
            return nil
        }
    }

    /// Tells a helper that the link is up, with his open projects and what its runs may do. One after another, so the last one counts.
    func tellLink(_ helper: CodeHelper) async throws {
        let before = telling
        let task = Task {
            _ = await before?.result
            guard let brain, let link = brainLink, helper === current else { return }
            let terms = await brain.terms()
            let now = Told(link: link, projects: store.folders.compactMap(\.projectId), terms: terms)
            // The helper may have gone to sleep meanwhile, which is no reason to wake it.
            guard now != told, link == brainLink, helper === current else { return }
            try await helper.joinBrain(link: link, projects: now.projects, terms: terms)
            if link == brainLink, helper === current { told = now }
        }
        telling = task
        try await task.value
    }

    /// Tries again later, for as long as the link is up: the Brain goes on showing this Mac's work as running.
    func comeBack() {
        guard brainLink != nil, !closed, !kept, returning == nil else { return }
        let wait = firstWait * (1 << min(falls, 6))
        falls += 1
        returning = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled else { return }
            await self?.cameBack()
        }
    }

    private func cameBack() async {
        returning = nil
        await takeWork()
    }

    /// The Brain began this task. The list may be on its way, and is older.
    func began(_ record: HarnessRecord) {
        guard !listing else { return begun.append(record) }
        guard byThread[record.threadId] == nil else { return }
        adopt(record, fresh: true)
        snapshot.threads.sort { ($0.createdAt ?? "") < ($1.createdAt ?? "") }
    }
}

extension CodeHelper {
    func joinBrain(link: String, projects: [String], terms: BrainRunner.Terms) async throws {
        let _: Nothing = try await ask("runner.connect", [
            "name": .string(terms.name), "folders": .array(projects.map(JSON.string)), "link": .string(link),
            "publish": .bool(terms.publish), "merge": .bool(terms.merge),
        ])
    }

    func leaveBrain() async throws { let _: Nothing = try await ask("runner.disconnect", [:]) }

    /// Hands over one frame from the Brain, in parts when it is too long for a line.
    func pass(_ text: String) async throws {
        var rest = text[...]
        repeat {
            var end = rest.utf8.index(rest.startIndex, offsetBy: HarnessSessions.partLimit, limitedBy: rest.endIndex) ?? rest.endIndex
            // Never within a character's bytes.
            while end < rest.endIndex, rest.utf8[end] & 0xC0 == 0x80 { rest.utf8.formIndex(before: &end) }
            let part = String(rest[..<end])
            rest = rest[end...]
            let _: Nothing = try await ask("runner.receive", ["text": .string(part), "more": rest.isEmpty ? nil : .bool(true)])
        } while !rest.isEmpty
    }
}
