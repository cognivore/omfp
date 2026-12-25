import Foundation

/// What a server's page may ask of this app: to open one of its forms, where the person decides. Nothing in it starts
/// work or names another server.
public enum PageRequest: Equatable, Sendable {
    case servers
    case work(WorkSource)

    /// `nil` for anything else, such as a request of a newer omfp.
    public init?(json: Data) {
        guard let raw = try? JSONDecoder().decode(Raw.self, from: json) else { return nil }
        switch raw.kind {
        case "servers": self = .servers
        case "work": self = .work(WorkSource(thread: raw.thread, project: raw.project))
        default: return nil
        }
    }

    private struct Raw: Decodable {
        let kind: String
        let thread: WorkSource.Thread?
        let project: String?
    }
}

/// The chat that may go along, and the project whose name is looked for on the other servers.
public struct WorkSource: Equatable, Sendable {
    public struct Thread: Decodable, Equatable, Sendable {
        public let id: String
        public let title: String
    }
    public let thread: Thread?
    public let project: String?

    public init(thread: Thread? = nil, project: String? = nil) {
        self.thread = thread
        self.project = project
    }
}

/// A server a page can start work on: its own (`name == nil`), or one paired with it.
public struct ReachableServer: Decodable, Equatable, Sendable {
    public let name: String?
    public let away: Bool
}

public struct Projects: Decodable, Equatable, Sendable {
    public struct Project: Decodable, Equatable, Identifiable, Sendable {
        public let id: String
        public let name: String
    }
    public let projects: [Project]
    /// The one to choose for the person; `nil` where the person has to.
    public let likely: String?
}

public struct Account: Decodable, Equatable, Identifiable, Sendable {
    public let offer: String
    public let access: String
    public let label: String
    public var id: String { offer }
}

/// How a start went on one server.
public enum StartResult: Decodable, Equatable, Sendable {
    case started(threadId: String)
    /// The connection ended before the answer: the agent may be running, so it is not asked again.
    case unknown
    case failed(why: String)

    private enum Keys: CodingKey { case kind, threadId, why }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "started": self = .started(threadId: try values.decode(String.self, forKey: .threadId))
        case "failed": self = .failed(why: try values.decode(String.self, forKey: .why))
        default: self = .unknown
        }
    }

    /// Whether asking once more cannot start the same work twice.
    public var mayAskAgain: Bool { if case .failed = self { true } else { false } }
}
