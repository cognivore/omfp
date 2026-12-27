import Foundation
import OmfpAddress
import Testing

private func server(_ text: String) throws -> ServerAddress { try ServerAddress(typed: text) }
private func url(_ text: String) throws -> URL { try #require(URL(string: text)) }

// spec: UI-2118, UI-682
@Test func guestSessionsStayWithTheirOriginalServer() throws {
    let both = ServerTabs(address: "mac.example", second: "dune.example")
    let mac = try #require(both.tabs.first)
    let dune = try #require(both.tabs.last)
    #expect(mac.guestStoreIdentifier == GuestLimits.guestDataStoreIdentifier)
    #expect(dune.guestStoreIdentifier != mac.guestStoreIdentifier)
    let remaining = ServerTabs(address: "", second: "dune.example")
    #expect(remaining.tabs.first?.guestStoreIdentifier == dune.guestStoreIdentifier)
}

// spec: UI-671, UI-682, UI-684
@Test func guestUrlsAllowWebPagesOffTheDaemonOnly() throws {
    let remote = try server("https://omfp.example.com")
    for allowed in [
        "https://github.com/login",
        "http://example.com/docs",
        "https://omfp.example.com.evil.test/",
        "https://omfp.example.com:8443/",
        "http://localhost:5173/",
        "about:blank",
        "blob:https://github.com/1234",
        "data:text/html,<h1>hi</h1>",
    ] {
        #expect(remote.allowsGuest(try url(allowed)), "expected allowed: \(allowed)")
    }
    for refused in [
        "https://omfp.example.com/",
        "https://omfp.example.com/app/ws/view",
        "https://OMFP.EXAMPLE.COM:443/x",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "omfp:///callback",
        "ftp://example.com/file",
        "about:srcdoc",
    ] {
        #expect(!remote.allowsGuest(try url(refused)), "expected refused: \(refused)")
    }
}

// spec: UI-671
@Test func guestUrlsBlockLoopbackAliasesOfLocalDaemonPort() throws {
    let local = try server("http://localhost:7420")
    for alias in [
        "http://localhost:7420/",
        "http://127.0.0.1:7420/",
        "http://127.0.0.2:7420/api",
        "http://sub.localhost:7420/",
        "http://[::1]:7420/",
        "http://0.0.0.0:7420/",
        "https://127.0.0.1:7420/",
    ] {
        #expect(!local.allowsGuest(try url(alias)), "expected loopback alias refused: \(alias)")
    }
    #expect(local.allowsGuest(try url("http://localhost:5173/")))
    #expect(local.allowsGuest(try url("http://127.0.0.1:8080/")))
}

// spec: UI-687, UI-696
@Test func setupParsingKeepsValidFieldsAndDropsMalformedEntries() {
    #expect(GuestSetup.parse(json: nil) == .empty)
    #expect(GuestSetup.parse(json: "not json") == .empty)
    let parsed = GuestSetup.parse(
        json: #"{"scripts":["a()", 42, "b()"],"channel":true,"windows":false,"extra":"ignored"}"#
    )
    #expect(parsed == GuestSetup(scripts: ["a()", "b()"], channel: true, windows: false))
    let nonBool = GuestSetup.parse(json: #"{"scripts":"nope","channel":"yes","windows":1}"#)
    #expect(nonBool == .empty)
}

// spec: UI-1611
@Test func shortcutParsingAndExactMatching() {
    let json = #"[{"id":"addr","key":"L","meta":true},{"id":"find","key":"f","ctrl":true,"shift":true},{"id":"","key":"x"},{"id":"bad","key":"x","alt":"yes"}]"#
    let list = GuestShortcut.parseList(json: json)
    #expect(list.count == 2)
    #expect(GuestShortcut.match(list, key: "l", ctrl: false, alt: false, shift: false, meta: true) == "addr")
    #expect(GuestShortcut.match(list, key: "L", ctrl: false, alt: false, shift: false, meta: true) == "addr")
    #expect(GuestShortcut.match(list, key: "l", ctrl: false, alt: false, shift: true, meta: true) == nil)
    #expect(GuestShortcut.match(list, key: "F", ctrl: true, alt: false, shift: true, meta: false) == "find")
    #expect(GuestShortcut.match(list, key: "f", ctrl: true, alt: false, shift: false, meta: false) == nil)

    let huge = String(repeating: "a", count: GuestLimits.maxShortcutsBytes + 1)
    #expect(GuestShortcut.parseList(json: huge).isEmpty)
}

// spec: UI-1720
@Test func instanceKeyValidationEnforcesNonEmptyAndSizeLimit() {
    #expect(GuestInstanceKey.valid(nil) == nil)
    #expect(GuestInstanceKey.valid("") == nil)
    #expect(GuestInstanceKey.valid("web:tab-1") == "web:tab-1")
    let maxKey = String(repeating: "k", count: GuestLimits.maxInstanceKeyBytes)
    #expect(GuestInstanceKey.valid(maxKey) == maxKey)
    #expect(GuestInstanceKey.valid(maxKey + "x") == nil)
}

// spec: UI-687, UI-698, UI-1724
@Test func heldMessageQueueEnforcesPerMessageTotalBytesAndCountLimits() {
    var queue = HeldMessageQueue()
    let oversized = String(repeating: "x", count: GuestLimits.maxMessageBytes + 1)
    #expect(!GuestMessage.withinLimit(oversized))
    let acceptedOversized = queue.enqueue(oversized, boundedCount: true)
    #expect(!acceptedOversized)

    for i in 0..<GuestLimits.maxHeldPosts {
        let accepted = queue.enqueue("{\"i\":\(i)}", boundedCount: true)
        #expect(accepted)
    }
    let acceptedOverCount = queue.enqueue("{\"i\":1000}", boundedCount: true)
    #expect(!acceptedOverCount)
    // Popups (unbounded count) still enforce the 4 MiB total byte cap.
    let acceptedPopup = queue.enqueue("{\"extra\":true}", boundedCount: false)
    #expect(acceptedPopup)
    let drained = queue.drain()
    #expect(drained.count == GuestLimits.maxHeldPosts + 1)
    #expect(queue.messages.isEmpty)
    #expect(queue.totalBytes == 0)

    let halfMeg = String(repeating: "a", count: 512 * 1024)
    for _ in 0..<8 {
        let accepted = queue.enqueue(halfMeg, boundedCount: false)
        #expect(accepted)
    }
    let acceptedOverBytes = queue.enqueue("x", boundedCount: false)
    #expect(!acceptedOverBytes)
}

// spec: UI-687
@Test func channelBootstrapEscapesStringsAndHidesSecretInClosure() {
    let script = GuestScripts.channelBootstrap(
        handlerName: "omfpGuestPost",
        deliverName: "__omfpDeliver_abc",
        secret: "s3cr3t\"'\\\n"
    )
    #expect(script.contains("Object.defineProperty(window, \"omfp\""))
    #expect(script.contains("if (token !== secret) return;"))
    #expect(script.contains("const maxBytes = \(GuestLimits.maxMessageBytes);"))
    #expect(GuestScripts.jsString("a\"b\\c\nd") == #""a\"b\\c\nd""#)
}

// spec: UI-2090
@Test func guestLinkClicksStayInEmbeddedBrowserInsteadOfUniversalLinks() throws {
    let remote = try server("https://omfp.example.com")
    let ddg = try url("https://duckduckgo.com/?q=mcmonad")
    let gh = try url("https://github.com/cognivore/mcmonad")

    // Tapping a same-frame http(s) link reloads programmatically to suppress iOS Universal Links.
    #expect(
        remote.decideGuestNavigation(
            url: gh, currentURL: ddg, targetIsMainFrame: true,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: true
        ) == .loadInPlace
    )

    // Tapping a target="_blank" link opens a new OMFP buffer before iOS Universal Links can hijack it.
    #expect(
        remote.decideGuestNavigation(
            url: gh, currentURL: ddg, targetIsMainFrame: nil,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: true
        ) == .openNewBuffer
    )
    #expect(
        remote.decideGuestNavigation(
            url: gh, currentURL: ddg, targetIsMainFrame: nil,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: false
        ) == .loadInPlace
    )

    // Programmatic loads (from loadInPlace), POST forms, subframes, and same-document #fragment anchors allow as-is.
    #expect(
        remote.decideGuestNavigation(
            url: gh, currentURL: ddg, targetIsMainFrame: true,
            isLinkActivated: false, httpMethod: "GET", handlesWindows: true
        ) == .allow
    )
    #expect(
        remote.decideGuestNavigation(
            url: try url("https://github.com/cognivore/mcmonad#readme"), currentURL: gh, targetIsMainFrame: true,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: true
        ) == .allow
    )
    #expect(
        remote.decideGuestNavigation(
            url: gh, currentURL: ddg, targetIsMainFrame: true,
            isLinkActivated: true, httpMethod: "POST", handlesWindows: true
        ) == .allow
    )
    #expect(
        remote.decideGuestNavigation(
            url: gh, currentURL: ddg, targetIsMainFrame: false,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: true
        ) == .allow
    )

    // Own daemon origin and disallowed schemes remain refused.
    #expect(
        remote.decideGuestNavigation(
            url: try url("https://omfp.example.com/chat"), currentURL: ddg, targetIsMainFrame: true,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: true
        ) == .cancel
    )
    #expect(
        remote.decideGuestNavigation(
            url: try url("github://repo"), currentURL: ddg, targetIsMainFrame: true,
            isLinkActivated: true, httpMethod: "GET", handlesWindows: true
        ) == .cancel
    )
}
