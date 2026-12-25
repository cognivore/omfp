import OmfpAddress
import SwiftUI

/// One task for several servers. Each server's own page starts it there, with the key only that page has; the chat
/// that goes along is fetched from the page it is on and handed to the others as it is.
@MainActor @Observable
final class WorkForm {
    /// A server that can be given work: one of this app, or one paired with it (`on`).
    @MainActor @Observable
    final class Target: Identifiable {
        enum Outcome: Equatable {
            case starting
            case done(StartResult)
        }

        let window: ServerWindow
        let on: String?
        let away: Bool
        var ticked = false
        fileprivate(set) var projects: [Projects.Project]?
        var project: String?
        fileprivate(set) var accounts: [Account]?
        var account: String?
        fileprivate(set) var problem: String?
        fileprivate(set) var outcome: Outcome?

        nonisolated var id: ObjectIdentifier { ObjectIdentifier(self) }

        init(window: ServerWindow, on: String?, away: Bool) {
            self.window = window
            self.on = on
            self.away = away
        }

        var name: String { on.map { "\($0) (through \(window.server.address.name))" } ?? window.server.address.name }

        fileprivate var chosen: Account? { accounts?.first { $0.offer == account } }

        /// Started, or perhaps: it is not asked again.
        var settled: Bool {
            switch outcome {
            case nil: false
            case .starting: true
            case .done(let result): !result.mayAskAgain
            }
        }

        var isDue: Bool { ticked && !settled && project != nil && chosen != nil }

        func findProjects(like name: String?) async {
            problem = nil
            do {
                let found = try await window.ask("projects", on.json, name.json, as: Projects.self)
                projects = found.projects
                if project == nil { project = found.likely }
            } catch { problem = ServerWindow.explain(error) }
        }

        func findAccounts() async {
            accounts = nil
            account = nil
            guard let project else { return }
            problem = nil
            do {
                let found = try await window.ask("accounts", on.json, project, as: [Account].self)
                // The person may have chosen another project meanwhile.
                guard project == self.project else { return }
                accounts = found
                account = found.first?.offer
            } catch {
                guard project == self.project else { return }
                problem = ServerWindow.explain(error)
            }
        }

        fileprivate func start(_ prompt: String, chat: String?) async {
            guard let project, let chosen else { return }
            var request: [String: Any] = [
                "project": project, "offer": chosen.offer, "access": chosen.access, "prompt": prompt,
            ]
            if let on { request["on"] = on }
            if let chat { request["chat"] = chat }
            outcome = .starting
            do {
                outcome = .done(try await window.ask("start", request, as: StartResult.self))
            } catch let away as ServerWindow.Away {
                outcome = .done(.failed(why: away.why))
            } catch {
                // The page was asked and did not answer: iOS may have ended it after it sent the work.
                outcome = .done(.unknown)
            }
        }
    }

    /// What one window can reach, or why it cannot be asked.
    struct Reach: Identifiable {
        let window: ServerWindow
        var targets: [Target]?
        var problem: String?
        var id: String { window.server.id }
    }

    let source: WorkSource
    var prompt = ""
    var takesChat = true
    private(set) var reaches: [Reach]
    private(set) var problem: String?
    private(set) var busy = false

    @ObservationIgnored private let fleet: Fleet
    @ObservationIgnored private let from: ServerWindow

    init(fleet: Fleet, from: ServerWindow, source: WorkSource) {
        self.fleet = fleet
        self.from = from
        self.source = source
        reaches = fleet.openAll().map { Reach(window: $0) }
    }

    var due: [Target] { reaches.flatMap { $0.targets ?? [] }.filter(\.isDue) }

    private var chatID: String? { takesChat ? source.thread?.id : nil }
    private var said: String {
        let typed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        return typed.isEmpty && chatID != nil ? "Continue the task from where this chat stopped." : prompt
    }
    /// As long as a server takes, counted as it counts.
    var tooLong: Bool { prompt.utf16.count > 65_536 }
    var canStart: Bool {
        !busy && !due.isEmpty && !tooLong && !said.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Asks one window for the servers it reaches; all windows are asked side by side.
    func look(at index: Int) async {
        guard reaches[index].targets == nil else { return }
        reaches[index].problem = nil
        let window = reaches[index].window
        do {
            let found = try await window.ask("servers", as: [ReachableServer].self)
            reaches[index].targets = found.map { Target(window: window, on: $0.name, away: $0.away) }
        } catch { reaches[index].problem = ServerWindow.explain(error) }
    }

    func start() async {
        busy = true
        problem = nil
        defer { busy = false }
        var chat: String?
        if let chatID {
            do { chat = try await from.ask("chat", chatID, as: String.self) } catch {
                problem = ServerWindow.explain(error)
                return
            }
        }
        let (task, along) = (said, chat)
        let starts = due.map { target in Task { await target.start(task, chat: along) } }
        for start in starts { await start.value }
    }

    func open(_ target: Target, thread: String) {
        fleet.bringToFront(target.window.server)
        fleet.form = nil
        Task { await target.window.tell("open", target.on.json, thread) }
    }
}

extension String? {
    /// As a page takes it.
    fileprivate var json: Any { self ?? NSNull() }
}

struct WorkScreen: View {
    @Bindable var work: WorkForm
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("What should the agents do?") {
                    TextField("Task", text: $work.prompt, axis: .vertical)
                        .lineLimit(3...10)
                        .accessibilityIdentifier("task")
                    if let thread = work.source.thread {
                        Toggle(thread.title.isEmpty ? "Take the whole chat along" : "Take the whole chat along: \(thread.title)",
                               isOn: $work.takesChat)
                    }
                    if work.tooLong {
                        Text("This is too long. Shorten it to 65,536 characters.").foregroundStyle(.red)
                    }
                }
                .disabled(work.busy)
                ForEach(Array(work.reaches.enumerated()), id: \.element.id) { index, reach in
                    Group {
                        if let targets = reach.targets {
                            ForEach(targets) { TargetSection(target: $0, work: work) }
                        } else {
                            Section(reach.window.server.address.name) {
                                if let problem = reach.problem {
                                    Text(problem).foregroundStyle(.red)
                                    Button("Ask again") { Task { await work.look(at: index) } }
                                } else {
                                    ProgressView()
                                }
                            }
                        }
                    }
                    .task { await work.look(at: index) }
                }
                if let problem = work.problem { Text(problem).foregroundStyle(.red) }
            }
            .navigationTitle("Start work")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.disabled(work.busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(work.due.count > 1 ? "Start on \(work.due.count)" : "Start") { Task { await work.start() } }
                        .disabled(!work.canStart)
                        .accessibilityIdentifier("start")
                }
            }
        }
        .interactiveDismissDisabled(work.busy)
    }
}

private struct TargetSection: View {
    @Bindable var target: WorkForm.Target
    let work: WorkForm

    var body: some View {
        Section {
            Toggle(target.name, isOn: $target.ticked).disabled(target.away || locked)
            if target.away { Text("Does not answer right now.").foregroundStyle(.secondary) }
            if target.ticked {
                if let projects = target.projects {
                    Picker("Project", selection: $target.project) {
                        if target.project == nil { Text("Choose").tag(String?.none) }
                        ForEach(projects) { Text($0.name).tag(String?.some($0.id)) }
                    }
                    .disabled(locked)
                } else if target.problem == nil {
                    ProgressView()
                }
                if let accounts = target.accounts {
                    if accounts.isEmpty {
                        Text("No account is set up for this project there.").foregroundStyle(.red)
                    } else {
                        Picker("Account", selection: $target.account) {
                            ForEach(accounts) { Text($0.label).tag(String?.some($0.offer)) }
                        }
                        .disabled(locked)
                    }
                }
                if let problem = target.problem {
                    Text(problem).foregroundStyle(.red)
                    Button("Ask again") { Task { await find() } }
                }
                outcome
            }
        }
        .task(id: target.ticked) { if target.ticked, target.projects == nil { await find() } }
        .onChange(of: target.project) { Task { await target.findAccounts() } }
    }

    private var locked: Bool { work.busy || target.settled }

    private func find() async {
        if target.projects == nil {
            await target.findProjects(like: work.source.project)
        } else {
            await target.findAccounts()
        }
    }

    @ViewBuilder private var outcome: some View {
        switch target.outcome {
        case nil: EmptyView()
        case .starting: HStack { ProgressView(); Text("Starting…") }
        case .done(.failed(let why)): Text(why).foregroundStyle(.red)
        case .done(.unknown):
            Text("The connection ended before the answer. The agent may be running: look there before you start it again.")
                .foregroundStyle(.red)
        case .done(.started(let thread)):
            Button("Started. Open the chat") { work.open(target, thread: thread) }
                .accessibilityIdentifier("open-chat")
        }
    }
}
