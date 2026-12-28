import Foundation

/// Limits and constants shared between the iOS host bridge and native guest web views (UI-682, UI-687, UI-698, UI-1611, UI-1720).
public enum GuestLimits {
    /// Maximum serialized JSON payload for `window.omfp.post` / `WebView.post` (1 MiB, UI-687).
    public static let maxMessageBytes = 1 << 20
    /// Maximum UTF-8 byte length for `instanceKey` (16 KiB, UI-1720).
    public static let maxInstanceKeyBytes = 16_384
    /// Maximum serialized JSON byte length for `data-shortcuts` (16 KiB, UI-1611).
    public static let maxShortcutsBytes = 16_384
    /// Maximum total buffered bytes held for an unowned popup or kept view (4 MiB, UI-698, UI-1724).
    public static let maxHeldBytes = 4 * maxMessageBytes
    /// Maximum buffered messages held for an unowned `instanceKey` view (UI-1724).
    public static let maxHeldPosts = 1_000
    /// Default seconds a waiting popup or unowned `instanceKey` view stays alive before closing (UI-698, UI-1724).
    public static let popupWaitSeconds: TimeInterval = 10
    /// Number of recent navigation/load events retained on a placeholder for hidden-view catch-up (UI-1723).
    public static let recordedEvents = 50
    /// Fixed identifier for the persistent, isolated guest `WKWebsiteDataStore` (separate from OMFP's own storage, UI-682).
    public static let guestDataStoreIdentifier = UUID(uuidString: "7B3E1E5A-9C4D-4F2B-8A6E-1D0F9E2C4B71")!
}

extension ServerTab {
    /// Keep the original guest profile on upgrade. Guest sites never share a store across servers (UI-2118).
    public var guestStoreIdentifier: UUID {
        switch slot {
        case .first: GuestLimits.guestDataStoreIdentifier
        case .second: UUID(uuid: (0x23, 0x7d, 0xd7, 0x43, 0x93, 0xfd, 0x4d, 0x72,
                                  0x97, 0x91, 0xb9, 0xfd, 0x84, 0x0d, 0xa2, 0x11))
        }
    }
}

extension ServerAddress {
    /// Effective TCP port of an `http` or `https` URL.
    private static func effectivePort(scheme: String, port: Int?) -> Int {
        if let port { return port }
        return scheme == "https" ? 443 : 80
    }

    /// Loopback host names matching `@omfp/kit`'s `isLoopback` (UI-671).
    public static func isLoopbackHost(_ rawHost: String) -> Bool {
        let host = rawHost.lowercased()
        if host == "localhost" || host.hasSuffix(".localhost") || host == "::1" || host == "[::1]" || host == "0.0.0.0" {
            return true
        }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        guard octets.count == 4, octets[0] == "127" else { return false }
        return octets.dropFirst().allSatisfy { part in
            !part.isEmpty && part.allSatisfy(\.isASCII) && part.allSatisfy(\.isNumber) && (Int(part) ?? 256) <= 255
        }
    }

    /// Whether a widget's guest `WebView` may navigate to `url` (UI-671, UI-682, UI-684):
    /// `about:blank`, `blob:`, `data:`, or any `http:` / `https:` URL off this daemon's origin (including loopback aliases).
    public func allowsGuest(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        switch scheme {
        case "about":
            return url.absoluteString == "about:blank"
        case "blob", "data":
            return true
        case "http", "https":
            if holds(url) { return false }
            guard let guestParts = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  let daemonParts = URLComponents(url: origin, resolvingAgainstBaseURL: false),
                  let guestHost = guestParts.host, !guestHost.isEmpty,
                  let daemonHost = daemonParts.host,
                  let daemonScheme = daemonParts.scheme?.lowercased()
            else { return false }
            let guestPort = Self.effectivePort(scheme: scheme, port: guestParts.port)
            let daemonPort = Self.effectivePort(scheme: daemonScheme, port: daemonParts.port)
            if guestPort == daemonPort && Self.isLoopbackHost(guestHost) && Self.isLoopbackHost(daemonHost) {
                return false
            }
            return true
        default:
            return false
        }
    }

    /// Whether `target` and `current` point to the exact same document and differ only by `#fragment`.
    private static func isSameDocumentFragment(_ target: URL, current: URL?) -> Bool {
        guard let current, target.fragment != nil else { return false }
        guard var a = URLComponents(url: target, resolvingAgainstBaseURL: true),
              var b = URLComponents(url: current, resolvingAgainstBaseURL: true)
        else { return false }
        a.fragment = nil
        b.fragment = nil
        return a.url == b.url
    }

    /// Pure navigation policy for a guest `WKWebView` (UI-671, UI-682, UI-696, UI-2090).
    /// Keeps `http(s)` links inside OMFP's embedded browser instead of letting iOS Universal Links launch
    /// native apps (GitHub, YouTube, X, Linear, etc.) by default.
    public func decideGuestNavigation(
        url: URL,
        currentURL: URL?,
        targetIsMainFrame: Bool?,
        isLinkActivated: Bool,
        httpMethod: String?,
        handlesWindows: Bool
    ) -> GuestNavigationDecision {
        let scheme = url.scheme?.lowercased() ?? ""
        let isHTTP = scheme == "http" || scheme == "https"
        let isGET = (httpMethod ?? "GET").uppercased() == "GET"

        switch targetIsMainFrame {
        case nil:
            guard allowsGuest(url) else { return .cancel }
            if isLinkActivated && isHTTP {
                if handlesWindows { return .openNewBuffer }
                if isGET { return .loadInPlace }
            }
            return .allow
        case true:
            guard allowsGuest(url) else { return .cancel }
            if isLinkActivated && isHTTP && isGET {
                if Self.isSameDocumentFragment(url, current: currentURL) {
                    return .allow
                }
                return .loadInPlace
            }
            return .allow
        case false:
            return .allow
        }
    }
}

/// How the iOS guest `WKWebView` delegate acts on a navigation action (UI-2090).
public enum GuestNavigationDecision: Equatable, Sendable {
    /// Allow WebKit to handle the navigation normally (programmatic loads, subframes, forms, `#fragment` jumps).
    case allow
    /// Cancel the user-activated action and reload via `webView.load(request)` so iOS skips Universal Links.
    case loadInPlace
    /// Cancel a `target="_blank"` link before Universal Links can intercept it and open a new buffer in OMFP.
    case openNewBuffer
    /// Refuse the navigation (daemon's own origin or disallowed scheme).
    case cancel
}

/// What a `WebView` placeholder asks of its native guest (`data-setup`, UI-687, UI-696).
public struct GuestSetup: Equatable, Sendable {
    public let scripts: [String]
    public let channel: Bool
    public let windows: Bool

    public static let empty = GuestSetup(scripts: [], channel: false, windows: false)

    public init(scripts: [String], channel: Bool, windows: Bool) {
        self.scripts = scripts
        self.channel = channel
        self.windows = windows
    }

    /// Returns `value` only when it is a true JSON boolean (not a numeric `NSNumber` such as `1` or `0`).
    static func strictBool(_ value: Any?) -> Bool? {
        guard let num = value as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
        return num.boolValue
    }

    /// Lenient parser matching Electron's `readSetup`: unknown fields and non-string scripts are dropped.
    public static func parse(json: String?) -> GuestSetup {
        guard let json, let data = json.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return .empty }
        let scripts = (raw["scripts"] as? [Any])?.compactMap { $0 as? String } ?? []
        let channel = strictBool(raw["channel"]) == true
        let windows = strictBool(raw["windows"]) == true
        return GuestSetup(scripts: scripts, channel: channel, windows: windows)
    }
}

/// A native guest shortcut registration (UI-1611). Omitted modifiers default to `false`.
public struct GuestShortcut: Equatable, Sendable {
    public let id: String
    public let key: String
    public let ctrl: Bool
    public let alt: Bool
    public let shift: Bool
    public let meta: Bool

    public init(id: String, key: String, ctrl: Bool = false, alt: Bool = false, shift: Bool = false, meta: Bool = false) {
        self.id = id
        self.key = key
        self.ctrl = ctrl
        self.alt = alt
        self.shift = shift
        self.meta = meta
    }

    /// Parses `data-shortcuts` JSON, enforcing the 16 KiB cap and dropping invalid entries.
    public static func parseList(json: String?) -> [GuestShortcut] {
        guard let json, json.utf8.count <= GuestLimits.maxShortcutsBytes,
              let data = json.data(using: .utf8),
              let items = try? JSONSerialization.jsonObject(with: data) as? [Any]
        else { return [] }
        var result: [GuestShortcut] = []
        for item in items {
            guard let dict = item as? [String: Any],
                  let id = dict["id"] as? String, !id.isEmpty,
                  let key = dict["key"] as? String, !key.isEmpty
            else { continue }
            let mod = { (name: String) -> Bool? in
                guard let value = dict[name] else { return false }
                return GuestSetup.strictBool(value)
            }
            guard let ctrl = mod("ctrl"), let alt = mod("alt"),
                  let shift = mod("shift"), let meta = mod("meta")
            else { continue }
            result.append(GuestShortcut(id: id, key: key, ctrl: ctrl, alt: alt, shift: shift, meta: meta))
        }
        return result
    }

    /// First matching shortcut ID, comparing `key` case-insensitively and all four modifiers exactly.
    public static func match(
        _ shortcuts: [GuestShortcut],
        key: String,
        ctrl: Bool,
        alt: Bool,
        shift: Bool,
        meta: Bool
    ) -> String? {
        let folded = key.lowercased()
        return shortcuts.first {
            $0.key.lowercased() == folded && $0.ctrl == ctrl && $0.alt == alt && $0.shift == shift && $0.meta == meta
        }?.id
    }
}

/// Validates a placeholder's `data-instance-key` (UI-1720).
public enum GuestInstanceKey {
    public static func valid(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty, raw.utf8.count <= GuestLimits.maxInstanceKeyBytes else { return nil }
        return raw
    }
}

/// Validates JSON payload size for `window.omfp.post` / `WebView.post` (UI-687).
public enum GuestMessage {
    public static func withinLimit(_ json: String) -> Bool {
        json.utf8.count <= GuestLimits.maxMessageBytes
    }
}

/// Bounded FIFO buffer for posts sent by an unowned popup or kept page before a placeholder attaches (UI-698, UI-1724).
public struct HeldMessageQueue: Equatable, Sendable {
    public private(set) var messages: [String] = []
    public private(set) var totalBytes: Int = 0

    public init() {}

    @discardableResult
    public mutating func enqueue(_ json: String, boundedCount: Bool) -> Bool {
        let size = json.utf8.count
        guard size <= GuestLimits.maxMessageBytes else { return false }
        guard totalBytes + size <= GuestLimits.maxHeldBytes else { return false }
        if boundedCount && messages.count >= GuestLimits.maxHeldPosts { return false }
        messages.append(json)
        totalBytes += size
        return true
    }

    public mutating func drain() -> [String] {
        let drained = messages
        messages.removeAll(keepingCapacity: false)
        totalBytes = 0
        return drained
    }
}

/// Pure builders for the guest-side scripts injected into top frames (UI-687).
public enum GuestScripts {
    /// Builds the frozen, unforgeable `window.omfp` bootstrap script for the guest's top frame.
    ///
    /// `secret` is captured only in the outer IIFE closure so `deliver.toString()` never reveals it,
    /// and page JS cannot spoof widget-to-guest messages even though `window.omfp` lives in the main world.
    public static func channelBootstrap(handlerName: String, deliverName: String, secret: String) -> String {
        let escapedHandler = jsString(handlerName)
        let escapedDeliver = jsString(deliverName)
        let escapedSecret = jsString(secret)
        return """
        (() => {
          if (window.top !== window) return;
          const secret = \(escapedSecret);
          const maxBytes = \(GuestLimits.maxMessageBytes);
          const listeners = new Set();
          const JSON_parse = JSON.parse;
          const JSON_stringify = JSON.stringify;
          const handlers = window.webkit && window.webkit.messageHandlers;
          const handler = handlers && handlers[\(escapedHandler)];
          const postNative = handler ? handler.postMessage.bind(handler) : null;
          Object.defineProperty(window, "omfp", {
            value: Object.freeze({
              post(data) {
                const json = JSON_stringify(data);
                if (json === undefined) throw new TypeError("omfp.post: the data has no JSON form");
                if (json.length > maxBytes) return;
                if (postNative) postNative(json);
              },
              listen(listener) {
                if (typeof listener !== "function") return () => {};
                listeners.add(listener);
                return () => { listeners.delete(listener); };
              }
            }),
            configurable: false,
            enumerable: true,
            writable: false
          });
          const deliver = (token, json) => {
            if (token !== secret) return;
            let data;
            try { data = JSON_parse(json); } catch { return; }
            for (const fn of [...listeners]) {
              try { fn(data); } catch (error) { console.error(error); }
            }
          };
          Object.defineProperty(window, \(escapedDeliver), {
            value: deliver,
            configurable: false,
            enumerable: false,
            writable: false
          });
        })();
        """
    }

    /// Escapes a Swift string as a valid JSON/JS string literal.
    public static func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let encoded = String(data: data, encoding: .utf8),
              encoded.count >= 2
        else { return "\"\"" }
        return String(encoded.dropFirst().dropLast())
    }
}
