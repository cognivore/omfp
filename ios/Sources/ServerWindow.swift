import AuthenticationServices
import OmfpAddress
import OSLog
import UIKit
import WebKit

private let log = Logger(subsystem: "omfp", category: "window")

/// One web view on one server, and the system's sign-in window when that server sends the person elsewhere.
///
/// The sign-in runs in `ASWebAuthenticationSession`: passkeys work there for any site, and this app cannot see what is
/// typed. The server ends it by opening `omfp:///path?query`, which is then opened in the web view. The secret half of
/// the sign-in stays in the web view's cookie, so the answer is worthless to anybody else (as PKCE, RFC 8252).
/// A window behind another never opens a sign-in; it waits until it is in front.
@MainActor @Observable
final class ServerWindow: NSObject {
    struct Problem: Equatable {
        let title: String
        let detail: String
        let icon: String
        let action: String
        /// Tried again by itself when the window is shown.
        var passes = false
    }

    /// Why the page was not asked at all.
    struct Away: Error { let why: String }

    let view: WKWebView
    private(set) var problem: Problem?
    private(set) var background = UIColor.systemBackground

    let server: SavedServer
    var isFront = false {
        didSet { if isFront && !oldValue { shown() } }
    }
    /// What the page asks of the app.
    @ObservationIgnored var asked: (PageRequest) -> Void = { _ in }

    private var address: ServerAddress { server.address }
    /// A pairing code until a page of the server took it: a sign-in in between must not lose it.
    @ObservationIgnored private var code: String?
    @ObservationIgnored private var loading = false
    @ObservationIgnored private var session: ASWebAuthenticationSession?
    @ObservationIgnored private var colour: NSKeyValueObservation?

    /// `code`: a pairing link's, which the page exchanges for a key.
    init(server: SavedServer, code: String? = nil) {
        self.code = code
        self.server = server
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.websiteDataStore = server.store.map(WKWebsiteDataStore.init(forIdentifier:)) ?? .default()
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.delegate = self
        configuration.userContentController.add(Messages(window: self), name: "omfp")
        #if DEBUG
        view.isInspectable = true
        #endif
        // The page's own colour continues behind the clock and the home bar.
        colour = view.observe(\.underPageBackgroundColor, options: [.initial, .new]) { [weak self] view, _ in
            MainActor.assumeIsolated { self?.background = view.underPageBackgroundColor ?? .systemBackground }
        }
        open(address.origin)
    }

    func recover() {
        problem = nil
        open(address.origin)
    }

    /// Forgets everything the page kept on this device.
    func erase() async {
        session?.cancel()
        view.stopLoading()
        view.configuration.userContentController.removeAllScriptMessageHandlers()
        let store = view.configuration.websiteDataStore
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }

    /// Back in front: a page that failed while the phone was offline is tried again. A page that is up reconnects by
    /// itself.
    func shown() {
        if problem?.passes == true { recover() }
    }

    private func open(_ url: URL) {
        loading = true
        view.load(URLRequest(url: code.map { address.pairing($0, at: url) } ?? url))
    }

    private func signIn(at url: URL) {
        guard session == nil else { return }
        guard isFront else {
            problem = Problem(
                title: "Sign in first", detail: "\(address.name) asks you to sign in. Open it once.",
                icon: "person.crop.circle.badge.exclamationmark", action: "Sign in", passes: true)
            return
        }
        let session = ASWebAuthenticationSession(
            url: url, callback: .customScheme(ServerAddress.returnScheme)
        ) { [weak self] returned, error in
            Task { @MainActor in self?.signedIn(returned, error) }
        }
        session.presentationContextProvider = self
        // Nothing of the sign-in is shared with or left in Safari: an unfinished one there would answer this one.
        session.prefersEphemeralWebBrowserSession = true
        self.session = session
        if !session.start() { signedIn(nil, nil) }
    }

    private func signedIn(_ returned: URL?, _ error: (any Error)?) {
        guard session != nil else { return }
        session = nil
        if let returned, let page = address.page(returned: returned) {
            problem = nil
            open(page)
            return
        }
        let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
        // The address the server answered with holds a one-time code, so it is not logged.
        log.error("sign-in ended without a page; cancelled: \(cancelled), answered: \(returned != nil)")
        problem = Problem(
            title: "Not signed in",
            detail: cancelled
                ? "You closed the sign-in window. Your chats are still on your server."
                : "Your server did not finish the sign-in. Try once more.",
            icon: "person.crop.circle.badge.exclamationmark", action: "Sign in")
    }

    private func failed(_ error: any Error) {
        loading = false
        let cause = error as NSError
        // A load this app itself stopped to open the sign-in or a link.
        if cause.domain == NSURLErrorDomain && cause.code == NSURLErrorCancelled { return }
        if cause.domain == "WebKitErrorDomain" && cause.code == 102 { return }
        log.error("load failed: \(cause.domain, privacy: .public) \(cause.code)")
        problem = Problem(
            title: "Cannot reach your omfp",
            detail: "\(address.name) did not answer: \(cause.localizedDescription)",
            icon: "wifi.exclamationmark", action: "Try again", passes: true)
    }
}

extension ServerWindow: WKNavigationDelegate {
    func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let mainFrame = action.targetFrame?.isMainFrame
        let route = address.route(
            url, mainFrame: mainFrame, loading: loading, tapped: action.navigationType == .linkActivated)
        if mainFrame == true { loading = route == .here }
        switch route {
        case .here: return .allow
        case .signIn: signIn(at: url)
        case .browser: await UIApplication.shared.open(url)
        case .refuse: log.notice("refused a page with scheme \(url.scheme ?? "none", privacy: .public)")
        }
        return .cancel
    }

    func webView(_ view: WKWebView, didCommit _: WKNavigation!) {
        guard let url = view.url, address.holds(url) else { return }
        loading = false
        problem = nil
        code = nil
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: any Error) { failed(error) }
    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: any Error) { failed(error) }

    /// iOS ends the page's process when memory is short; omfp resumes where it was.
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        log.notice("the page's process ended; reloading")
        loading = true
        view.reload()
    }
}

extension ServerWindow: WKUIDelegate {
    /// A new window: a link meant for the browser.
    func webView(
        _: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        if let url = action.request.url,
           address.route(url, mainFrame: nil, loading: false, tapped: true) == .browser {
            UIApplication.shared.open(url)
        }
        return nil
    }

    /// The person is asked by iOS once for the app; this server's own page is not asked about again.
    func webView(
        _: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy _: WKFrameInfo,
        type _: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        var parts = URLComponents()
        parts.scheme = origin.protocol
        parts.host = origin.host
        parts.port = origin.port == 0 ? nil : origin.port
        return parts.url.map(address.holds) == true ? .grant : .deny
    }
}

extension ServerWindow: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}

extension ServerWindow: UIScrollViewDelegate {
    /// The page fits its window and scrolls inside. While the keyboard opens, iOS would move the whole page up and back.
    func scrollViewDidScroll(_ scroll: UIScrollView) {
        if scroll.zoomScale == scroll.minimumZoomScale, scroll.contentOffset != .zero { scroll.contentOffset = .zero }
    }
}

// MARK: - The page's side: `window.omfpApp` (ui/packages/app/src/sdk/phone-app.ts)

extension ServerWindow {
    /// Asks the page for `name(arguments)`. Throws `Away` when it was not asked; any other failure is the page's own.
    func ask<Answer: Decodable>(_ name: String, _ arguments: Any..., as _: Answer.Type) async throws -> Answer {
        let json = try await run(name, arguments)
        return try JSONDecoder().decode(Answer.self, from: Data(json.utf8))
    }

    /// As `ask`, where a failure needs no answer: the page shows it.
    func tell(_ name: String, _ arguments: Any...) async {
        do { _ = try await run(name, arguments) } catch {
            log.error("the page did not take \(name, privacy: .public)")
        }
    }

    static func explain(_ error: any Error) -> String {
        if let away = error as? Away { return away.why }
        let cause = error as NSError
        guard let said = cause.userInfo["WKJavaScriptExceptionMessage"] as? String else {
            return "The page did not answer. Try again."
        }
        return said.hasPrefix("Error: ") ? String(said.dropFirst("Error: ".count)) : said
    }

    private func run(_ name: String, _ arguments: [Any]) async throws -> String {
        try await untilLoaded()
        // Waits for the page to be connected; `null` when it does not get there.
        let script = """
            const until = Date.now() + 10000;
            while (window.omfpApp === undefined) {
                if (Date.now() > until) return null;
                await new Promise((again) => setTimeout(again, 100));
            }
            return JSON.stringify((await window.omfpApp[name](...args)) ?? null);
            """
        let answer = try await view.callAsyncJavaScript(
            script, arguments: ["name": name, "args": arguments], in: nil, contentWorld: .page)
        guard let json = answer as? String else {
            throw Away(why: "\(address.name) is not connected. Open it once: it may need its pairing link or a newer omfp.")
        }
        return json
    }

    private func untilLoaded() async throws {
        for _ in 0..<150 {
            if let problem { throw Away(why: "\(problem.title). \(problem.detail)") }
            if !loading { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw Away(why: "\(address.name) did not answer. Try again.")
    }

    /// The web view keeps its message handler, which must not keep the window.
    private final class Messages: NSObject, WKScriptMessageHandler {
        weak var window: ServerWindow?
        init(window: ServerWindow) { self.window = window }

        func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
                  let window, window.address.holds(url),
                  JSONSerialization.isValidJSONObject(message.body),
                  let json = try? JSONSerialization.data(withJSONObject: message.body),
                  let request = PageRequest(json: json)
            else { return }
            window.asked(request)
        }
    }
}
