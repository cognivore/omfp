import Foundation

/// What a person pastes to add a server: its address, or a pairing link (`https://omfp.example/#pair=…`), whose code
/// opens it once and gives this app a key of its own. The code is never stored.
public struct ServerLink: Equatable, Sendable {
    public let address: ServerAddress
    public let code: String?

    public init(typed: String) throws(ServerAddress.Problem) {
        address = try ServerAddress(typed: typed)
        let parts = typed.trimmingCharacters(in: .whitespacesAndNewlines).split(
            separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, parts[1].hasPrefix("pair=") else {
            code = nil
            return
        }
        let found = String(parts[1].dropFirst("pair=".count))
        guard found.wholeMatch(of: /[A-Za-z0-9_\-]{32,64}/) != nil else { throw .brokenLink }
        code = found
    }
}

extension ServerAddress {
    /// `page` of this server with the code in its fragment, which neither the server nor anything on the way sees.
    public func pairing(_ code: String, at page: URL? = nil) -> URL {
        var parts = URLComponents(url: page ?? origin, resolvingAgainstBaseURL: false)
        parts?.fragment = "pair=" + code
        return parts?.url ?? origin
    }

    /// What the app calls this server.
    public var name: String {
        let host = origin.host() ?? origin.absoluteString
        return origin.port.map { "\(host):\($0)" } ?? host
    }
}
