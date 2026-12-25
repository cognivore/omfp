import Foundation
import OmfpAddress
import Observation

/// The servers of this app and their windows. Each window has website data of its own and never learns of the others:
/// what goes from one to another passes through this app, where the person starts it.
@MainActor @Observable
final class Fleet {
    enum Form: Identifiable {
        case servers
        case work(WorkForm)

        var id: String {
            switch self {
            case .servers: "servers"
            case .work: "work"
            }
        }
    }

    private(set) var saved: SavedServers
    /// Those opened since the start, which stay loaded, in no order.
    private(set) var windows: [String: ServerWindow] = [:]
    var form: Form?

    @ObservationIgnored private let defaults: UserDefaults
    private static let serversKey = "servers"
    private static let openServersKey = "openServers"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        saved = SavedServers(
            stored: defaults.string(forKey: Self.serversKey), former: defaults.string(forKey: "address"))
        showCurrent()
    }

    var front: ServerWindow? { saved.current.flatMap { windows[$0.id] } }

    /// Opens `link`'s server, paired by its code if it has one.
    func add(_ link: ServerLink) {
        let server = saved.add(link.address, store: UUID())
        if let code = link.code {
            // A new window: in one that is already there, another fragment alone would not load the page again.
            windows[server.id] = nil
            _ = window(of: server, code: code)
        }
        changed()
    }

    func bringToFront(_ server: SavedServer) {
        saved.bringToFront(server.id)
        changed()
    }

    /// Forgets the server with everything its page kept here. Answers whether the server confirmed that this app's
    /// key opens it no more.
    func remove(_ server: SavedServer) async -> Bool {
        let window = window(of: server)
        let confirmed = (try? await window.ask("leave", as: Bool.self)) ?? false
        await window.erase()
        windows[server.id] = nil
        saved.remove(server.id)
        changed()
        return confirmed
    }

    /// Every server's window, opened behind the one in front where it was not yet.
    func openAll() -> [ServerWindow] { saved.all.map { window(of: $0) } }

    /// The app is in front again.
    func shown() {
        // The way to the list from iOS Settings, whatever the page shows.
        if defaults.bool(forKey: Self.openServersKey) {
            defaults.set(false, forKey: Self.openServersKey)
            form = .servers
        }
        front?.shown()
    }

    private func changed() {
        defaults.set(saved.stored, forKey: Self.serversKey)
        showCurrent()
    }

    private func showCurrent() {
        guard let current = saved.current else { return }
        let shown = window(of: current)
        for window in windows.values { window.isFront = window === shown }
    }

    private func window(of server: SavedServer, code: String? = nil) -> ServerWindow {
        if let known = windows[server.id] { return known }
        let made = ServerWindow(server: server, code: code)
        made.asked = { [weak self, weak made] request in
            guard let self, let made, made.isFront, form == nil else { return }
            switch request {
            case .servers: form = .servers
            case .work(let source): form = .work(WorkForm(fleet: self, from: made, source: source))
            }
        }
        windows[server.id] = made
        return made
    }
}
