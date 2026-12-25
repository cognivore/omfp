import Foundation

/// One server this app opens. `store` names the website data only its page can read; the server kept from the first
/// version of this app has none and stays in the app's common store, where its sign-in is.
public struct SavedServer: Equatable, Identifiable, Sendable {
    public let address: ServerAddress
    public let store: UUID?
    public var id: String { address.origin.absoluteString }

    public init(address: ServerAddress, store: UUID?) {
        self.address = address
        self.store = store
    }
}

/// The servers of this app, in the order they were added, and the one in front. No address appears twice, and there is
/// one in front whenever there is one at all.
public struct SavedServers: Equatable, Sendable {
    public private(set) var all: [SavedServer]
    private var front: String?

    public var current: SavedServer? { all.first { $0.id == front } ?? all.first }

    /// - Parameters:
    ///   - stored: what `stored` gave, or `nil` at the first start.
    ///   - former: the one address the first version of this app kept.
    public init(stored: String?, former: String?) {
        guard let stored, let kept = try? JSONDecoder().decode(Kept.self, from: Data(stored.utf8)) else {
            all = (try? ServerAddress(typed: former ?? "")).map { [SavedServer(address: $0, store: nil)] } ?? []
            return
        }
        all = []
        front = kept.front
        for server in kept.servers {
            guard let address = try? ServerAddress(typed: server.origin) else { continue }
            let saved = SavedServer(address: address, store: server.store)
            if !all.contains(where: { $0.id == saved.id }) { all.append(saved) }
        }
    }

    /// Adds `address` unless it is there, and puts it in front.
    @discardableResult
    public mutating func add(_ address: ServerAddress, store: UUID) -> SavedServer {
        let id = address.origin.absoluteString
        front = id
        if let known = all.first(where: { $0.id == id }) { return known }
        let added = SavedServer(address: address, store: store)
        all.append(added)
        return added
    }

    public mutating func bringToFront(_ id: String) {
        if all.contains(where: { $0.id == id }) { front = id }
    }

    public mutating func remove(_ id: String) {
        all.removeAll { $0.id == id }
        if front == id { front = nil }
    }

    public var stored: String {
        let kept = Kept(servers: all.map { .init(origin: $0.id, store: $0.store) }, front: front)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        // Strings and UUIDs always encode.
        return (try? encoder.encode(kept)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    private struct Kept: Codable {
        struct Server: Codable {
            let origin: String
            let store: UUID?
        }
        let servers: [Server]
        let front: String?
    }
}
