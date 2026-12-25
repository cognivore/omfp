import OmfpAddress
import SwiftUI
import WebKit

/// The app's screens, used by a script. It presses what is in the pages, fills the app's forms through their models,
/// and says on its output how it went (ui/packages/e2e/src/phone-app.ts).
@main
struct JourneyApp: App {
    @State private var fleet = Fleet()

    var body: some Scene {
        WindowGroup {
            MainScreen(fleet: fleet).task {
                setvbuf(stdout, nil, _IOLBF, 0)
                do {
                    try await Journey(fleet: fleet).run()
                    print("DONE")
                } catch {
                    await Journey(fleet: fleet).shot("failed")
                    print("FAILED \(error)")
                }
            }
        }
    }
}

struct Stuck: Error, CustomStringConvertible { let description: String }

@MainActor
struct Journey {
    let fleet: Fleet

    func run() async throws {
        let given = ProcessInfo.processInfo.environment
        let first = try ServerLink(typed: given["FIRST_LINK"] ?? ""), second = try ServerLink(typed: given["SECOND_LINK"] ?? "")

        fleet.add(first)
        try await press("[data-testid=area-button][data-area=threads]")
        await shot("1-first")
        try await press("[data-testid=servers-open]")
        try await press("[data-testid=servers-app]")
        try await until("the app's own list") { if case .servers = fleet.form { true } else { false } }
        await shot("2-servers")
        fleet.form = nil
        fleet.add(second)
        try await press("[data-testid=area-button][data-area=threads]")
        await shot("3-second")

        // One task on both, asked for in the page.
        try await press("[data-testid=servers-open]")
        try await press("[data-testid=servers-start]")
        var work = try await form()
        guard work.reaches.count == 2 else { throw Stuck(description: "the form shows \(work.reaches.count) servers") }
        work.prompt = "Do your half."
        for reach in work.reaches { try await tick(reach.window, in: work) }
        await shot("4-ready")
        try await until("both to be ready") { work.canStart && work.due.count == 2 }
        await work.start()
        await shot("5-started")
        let begun = try work.reaches.map { try started(own($0.window, in: work)) }
        guard !work.canStart else { throw Stuck(description: "the same work could start twice") }

        // The first server's chat, opened from the form and continued on the second.
        let source = try own(work.reaches[0].window, in: work)
        work.open(source, thread: begun[0])
        try await until("the first server in front") { fleet.front === source.window && fleet.form == nil }
        try await until("its chat") {
            await holds("document.querySelector('[data-testid=message]') !== null")
        }
        await shot("6-chat")
        try await press("[data-testid=phone-continue]")
        try await press("[data-testid=handoff-servers]")
        work = try await form()
        guard work.source.thread?.id == begun[0], work.takesChat else { throw Stuck(description: "the form lost the chat") }
        let other = work.reaches[1].window
        try await tick(other, in: work)
        try await until("the second to be ready") { work.canStart }
        await shot("7-continue")
        await work.start()
        if let problem = work.problem { throw Stuck(description: "the chat did not go along: \(problem)") }
        let thread = try started(own(other, in: work))
        work.open(try own(other, in: work), thread: thread)
        try await until("the continued chat") {
            guard fleet.front === other else { return false }
            return await holds("document.querySelector('[data-testid=message]') !== null")
        }
        await shot("8-continued")

        fleet.form = .servers
        guard await fleet.remove(other.server) else { throw Stuck(description: "the removed server did not confirm") }
        guard fleet.saved.all.count == 1, fleet.front === source.window else { throw Stuck(description: "the wrong server went") }
        await shot("9-removed")
    }

    private func form() async throws -> WorkForm {
        var found: WorkForm?
        try await until("the form for starting work") {
            if case .work(let work) = fleet.form { found = work }
            return found?.reaches.allSatisfy { $0.targets != nil } == true
        }
        return try found ?? { throw Stuck(description: "no form") }()
    }

    private func own(_ window: ServerWindow, in work: WorkForm) throws -> WorkForm.Target {
        guard let target = work.reaches.first(where: { $0.window === window })?.targets?.first(where: { $0.on == nil })
        else { throw Stuck(description: "\(window.server.address.name) is not in the form") }
        return target
    }

    /// As a person's press: the form's own view then looks up the project and the account.
    private func tick(_ window: ServerWindow, in work: WorkForm) async throws {
        let target = try own(window, in: work)
        target.ticked = true
        try await until("\(target.name)'s project and account (\(target.problem ?? "no problem"))") { target.isDue }
    }

    private func started(_ target: WorkForm.Target) throws -> String {
        guard case .done(.started(let thread)) = target.outcome else {
            throw Stuck(description: "\(target.name): \(String(describing: target.outcome))")
        }
        return thread
    }

    private func holds(_ script: String) async -> Bool {
        (try? await fleet.front?.view.evaluateJavaScript(script)) as? Bool == true
    }

    private func press(_ selector: String) async throws {
        try await until(selector) {
            let script = """
                (() => { const found = document.querySelector('\(selector)');
                if (!found || found.disabled) return false; found.click(); return true; })()
                """
            return await holds(script)
        }
    }

    private func until(_ what: String, _ holds: () async -> Bool) async throws {
        for _ in 0..<300 {
            if await holds() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw Stuck(description: "waited for \(what); \(fleet.front?.problem?.detail ?? "no problem shown")")
    }

    func shot(_ name: String) async {
        try? await Task.sleep(for: .seconds(1))
        print("SHOT \(name)")
        try? await Task.sleep(for: .seconds(2))
    }
}
