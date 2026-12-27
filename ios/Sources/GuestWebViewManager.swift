import OmfpAddress
import OSLog
import UIKit
import WebKit

private let guestLog = Logger(subsystem: "omfp", category: "webviews")

/// Overlay container that lets touches pass through anywhere a visible native guest `WKWebView` does not sit.
final class PassThroughContainerView: UIView {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        return hit === self ? nil : hit
    }
}

/// Breaks the strong reference cycle between `WKUserContentController` and its message handlers.
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// A native guest `WKWebView` supporting focus tracking (UI-688) and reserved hardware keyboard shortcuts (UI-1611).
final class GuestWebView: BarlessWebView {
    var onFocusChange: ((Bool) -> Void)?
    var onShortcutCheck: ((UIKey) -> Bool)?
    private var heldKeys: Set<String> = []

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocusChange?(true) }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onFocusChange?(false) }
        return ok
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var remaining: Set<UIPress> = []
        for press in presses {
            if let key = press.key {
                let code = "\(key.keyCode.rawValue):\(key.modifierFlags.rawValue)"
                if heldKeys.contains(code) {
                    continue
                }
                if onShortcutCheck?(key) == true {
                    heldKeys.insert(code)
                    continue
                }
            }
            remaining.insert(press)
        }
        if !remaining.isEmpty {
            super.pressesBegan(remaining, with: event)
        }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if let key = press.key {
                heldKeys.remove("\(key.keyCode.rawValue):\(key.modifierFlags.rawValue)")
            }
        }
        super.pressesEnded(presses, with: event)
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if let key = press.key {
                heldKeys.remove("\(key.keyCode.rawValue):\(key.modifierFlags.rawValue)")
            }
        }
        super.pressesCancelled(presses, with: event)
    }
}

/// Manages native guest `WKWebView`s for every `[data-omfp-web-view]` placeholder in one OMFP window (UI-682..UI-698,
/// UI-1611, UI-1720..UI-1725, UI-2118). Guests of one server share a persistent `WKWebsiteDataStore` separate from OMFP's
/// storage so third-party logins persist across launches without touching OMFP's cookies or token.
@MainActor
final class GuestWebViewManager: NSObject {
    let overlayView: PassThroughContainerView
    private weak var hostWebView: WKWebView?
    private let server: ServerAddress
    private let guestStore: WKWebsiteDataStore
    private(set) var selected: Bool

    /// Placeholder ID → active guest entry.
    private var entries: [String: GuestEntry] = [:]
    /// Kept pages detached from any placeholder, waiting up to `popupWaitSeconds` for a placeholder with the same key.
    private var keptEntries: [String: GuestEntry] = [:]
    /// Popups opened via `window.open`, waiting up to `popupWaitSeconds` for a placeholder with `data-popup`.
    private var waitingPopups: [String: GuestEntry] = [:]

    init(tab: ServerTab, hostWebView: WKWebView, selected: Bool) {
        self.server = tab.server
        self.selected = selected
        self.hostWebView = hostWebView
        self.guestStore = WKWebsiteDataStore(forIdentifier: tab.guestStoreIdentifier)
        self.overlayView = PassThroughContainerView(frame: .zero)
        self.overlayView.backgroundColor = .clear
        self.overlayView.clipsToBounds = true
        super.init()
    }

    private var pages: [GuestEntry] {
        Array(entries.values) + Array(keptEntries.values) + Array(waitingPopups.values)
    }

    func select(_ now: Bool) {
        selected = now
        guard !now else { return }
        for entry in pages {
            let view = entry.webView
            if view.microphoneCaptureState != .none { view.setMicrophoneCaptureState(.none) }
            if view.cameraCaptureState != .none { view.setCameraCaptureState(.none) }
        }
    }

    func close() {
        let all = pages
        entries.removeAll()
        keptEntries.removeAll()
        waitingPopups.removeAll()
        for entry in all {
            entry.teardown()
            entry.webView.loadHTMLString("", baseURL: nil)
        }
    }

    /// Tears down transient placeholders when OMFP's own page reloads; `instanceKey` pages enter their grace window.
    func resetForHostReload() {
        let current = Array(entries.keys)
        for id in current {
            detachPlaceholder(id)
        }
    }

    /// Handles one JSON payload posted to `window.webkit.messageHandlers.omfpBridge` from OMFP's own top frame.
    func handleBridgePayload(_ text: String) {
        guard let data = text.data(using: .utf8),
              let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let action = message["action"] as? String
        else { return }

        switch action {
        case "openExternal":
            if selected, let raw = message["url"] as? String, let url = URL(string: raw),
               ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
                UIApplication.shared.open(url)
            }
        case "sync":
            if let slots = message["slots"] as? [[String: Any]] {
                reconcile(slots: slots)
            }
        case "command":
            guard let id = message["id"] as? String, let name = message["name"] as? String else { return }
            runCommand(id: id, name: name)
        case "post":
            guard let id = message["id"] as? String, let json = message["json"] as? String,
                  GuestMessage.withinLimit(json)
            else { return }
            entries[id]?.deliver(json: json)
        case "edit":
            guard let id = message["id"] as? String, let name = message["name"] as? String else { return }
            runEdit(id: id, name: name)
        case "insertCSS":
            guard let id = message["id"] as? String, let key = message["key"] as? Int,
                  let css = message["css"] as? String
            else { return }
            insertCSS(id: id, key: key, css: css)
        case "find":
            guard let id = message["id"] as? String, let key = message["key"] as? Int,
                  let text = message["text"] as? String
            else { return }
            let forward = (message["forward"] as? Bool) != false
            let matchCase = (message["matchCase"] as? Bool) == true
            let next = (message["next"] as? Bool) == true
            findInPage(id: id, key: key, text: text, forward: forward, matchCase: matchCase, next: next)
        case "stopFind":
            guard let id = message["id"] as? String else { return }
            stopFind(id: id)
        case "close":
            guard let id = message["id"] as? String else { return }
            closeKept(id: id)
        default:
            break
        }
    }

    // MARK: - Reconciliation

    private func reconcile(slots: [[String: Any]]) {
        var present: Set<String> = []
        for raw in slots {
            guard let id = raw["id"] as? String, !id.isEmpty else { continue }
            present.insert(id)

            let urlString = (raw["url"] as? String) ?? "about:blank"
            let setupJSON = raw["setup"] as? String
            let setup = GuestSetup.parse(json: setupJSON)
            let popupToken = raw["popup"] as? String
            let instanceKey = GuestInstanceKey.valid(raw["instanceKey"] as? String)
            let shortcuts = GuestShortcut.parseList(json: raw["shortcuts"] as? String)
            let rect = CGRect(
                x: (raw["x"] as? Double) ?? 0,
                y: (raw["y"] as? Double) ?? 0,
                width: max(0, (raw["w"] as? Double) ?? 0),
                height: max(0, (raw["h"] as? Double) ?? 0)
            )
            let visible = (raw["visible"] as? Bool) == true
            let covered = (raw["covered"] as? Bool) == true

            var entry = entries[id]

            // Recreate if instanceKey changed, or (for non-kept views) setup or popup token changed.
            if let existing = entry {
                let keyChanged = existing.instanceKey != instanceKey
                let unkeyedChanged = instanceKey == nil && (existing.setup != setup || existing.popupToken != popupToken)
                if keyChanged || unkeyedChanged {
                    detachPlaceholder(id)
                    entry = nil
                }
            }

            if entry == nil {
                entry = acquireEntry(
                    id: id, urlString: urlString, setup: setup, popupToken: popupToken, instanceKey: instanceKey
                )
            }
            guard let active = entry else { continue }

            // Kept views update setup in place and reload (UI-1723).
            if active.instanceKey != nil && active.setup != setup {
                active.updateSetupAndReload(setup)
            }

            active.shortcuts = shortcuts

            // Load a new URL only when the widget explicitly changed `data-url` (not when the page itself navigated).
            if urlString != active.requestedURL {
                active.requestedURL = urlString
                if let url = URL(string: urlString), server.allowsGuest(url),
                   active.webView.url?.absoluteString != urlString {
                    active.webView.load(URLRequest(url: url))
                }
            }

            applyGeometry(entry: active, rect: rect, visible: visible, covered: covered)
        }

        for id in Array(entries.keys) where !present.contains(id) {
            detachPlaceholder(id)
        }
    }

    private func acquireEntry(
        id: String, urlString: String, setup: GuestSetup, popupToken: String?, instanceKey: String?
    ) -> GuestEntry? {
        // 1. Reclaim an existing kept view under `instanceKey` (UI-1720).
        if let key = instanceKey, let kept = keptEntries.removeValue(forKey: key) {
            kept.cancelWaitTimer()
            kept.bind(placeholderID: id)
            kept.requestedURL = urlString
            entries[id] = kept
            if kept.webView.superview !== overlayView {
                overlayView.addSubview(kept.webView)
            }
            kept.flushHeldMessages()
            kept.emitCurrentLocation()
            return kept
        }

        // 2. Adopt a waiting popup under `popupToken` (UI-698).
        if let token = popupToken {
            if let popup = waitingPopups.removeValue(forKey: token) {
                popup.cancelWaitTimer()
                popup.instanceKey = instanceKey
                popup.popupToken = token
                popup.requestedURL = urlString
                popup.bind(placeholderID: id)
                entries[id] = popup
                overlayView.addSubview(popup.webView)
                popup.flushHeldMessages()
                popup.emitCurrentLocation()
                return popup
            }
            if urlString == "about:blank" {
                reportClosed(id: id)
                return nil
            }
        }

        // 3. Create a fresh guest `WKWebView` backed by the isolated persistent store.
        let config = makeGuestConfiguration()
        let entry = GuestEntry(
            manager: self,
            placeholderID: id,
            setup: setup,
            instanceKey: instanceKey,
            popupToken: popupToken,
            requestedURL: urlString,
            configuration: config
        )
        entries[id] = entry
        overlayView.addSubview(entry.webView)
        if let url = URL(string: urlString), server.allowsGuest(url), urlString != "about:blank" {
            entry.webView.load(URLRequest(url: url))
        }
        return entry
    }

    private func detachPlaceholder(_ id: String) {
        guard let entry = entries.removeValue(forKey: id) else { return }
        if entry.hasFocus {
            _ = entry.webView.resignFirstResponder()
            if selected { _ = hostWebView?.becomeFirstResponder() }
        }
        entry.webView.isHidden = true
        entry.webView.removeFromSuperview()
        entry.unbind()

        if let key = entry.instanceKey, !entry.closed {
            // Keep the page alive for `popupWaitSeconds` so switching views/tabs can reclaim it without reload.
            keptEntries[key] = entry
            entry.scheduleWaitTimer(seconds: GuestLimits.popupWaitSeconds) { [weak self] in
                guard let self, self.keptEntries[key] === entry else { return }
                self.keptEntries.removeValue(forKey: key)
                entry.teardown()
            }
        } else {
            entry.teardown()
        }
    }

    private func closeKept(id: String) {
        if let entry = entries.removeValue(forKey: id) {
            entry.closed = true
            if let key = entry.instanceKey { keptEntries.removeValue(forKey: key) }
            entry.teardown()
            reportClosed(id: id)
        }
    }

    private func applyGeometry(entry: GuestEntry, rect: CGRect, visible: Bool, covered: Bool) {
        guard let id = entry.placeholderID else { return }
        if !visible {
            if entry.hasFocus {
                _ = entry.webView.resignFirstResponder()
                if selected { _ = hostWebView?.becomeFirstResponder() }
            }
            entry.webView.isHidden = true
            if entry.isFrozen {
                entry.isFrozen = false
                reportThaw(id: id)
            }
            return
        }

        if entry.webView.frame != rect {
            entry.webView.frame = rect
        }

        if covered {
            if entry.hasFocus {
                _ = entry.webView.resignFirstResponder()
                if selected { _ = hostWebView?.becomeFirstResponder() }
            }
            if !entry.isFrozen {
                entry.isFrozen = true
                let snapConfig = WKSnapshotConfiguration()
                entry.webView.takeSnapshot(with: snapConfig) { [weak self, weak entry] image, _ in
                    guard let self, let entry, entry.isFrozen, let currentID = entry.placeholderID else { return }
                    if let png = image?.pngData() {
                        let dataURL = "data:image/png;base64,\(png.base64EncodedString())"
                        self.reportFreeze(id: currentID, dataURL: dataURL)
                    }
                    entry.webView.isHidden = true
                }
            } else {
                entry.webView.isHidden = true
            }
        } else {
            entry.webView.isHidden = false
            if entry.isFrozen {
                entry.isFrozen = false
                reportThaw(id: id)
            }
        }
    }

    // MARK: - Commands & Helpers

    private func makeGuestConfiguration() -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = guestStore
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        return config
    }

    private func runCommand(id: String, name: String) {
        guard let entry = entries[id] else { return }
        switch name {
        case "reload":
            entry.webView.reload()
        case "back":
            if entry.webView.canGoBack { entry.webView.goBack() }
        case "forward":
            if entry.webView.canGoForward { entry.webView.goForward() }
        case "focus":
            if selected && !entry.webView.isHidden && !entry.isFrozen {
                _ = entry.webView.becomeFirstResponder()
            }
        case "blur":
            if entry.hasFocus {
                _ = entry.webView.resignFirstResponder()
                if selected { _ = hostWebView?.becomeFirstResponder() }
            }
        default:
            break
        }
    }

    private func runEdit(id: String, name: String) {
        guard selected, let webView = entries[id]?.webView else { return }
        let selector: Selector? = switch name {
        case "cut": #selector(UIResponderStandardEditActions.cut(_:))
        case "copy": #selector(UIResponderStandardEditActions.copy(_:))
        case "paste": #selector(UIResponderStandardEditActions.paste(_:))
        case "selectAll": #selector(UIResponderStandardEditActions.selectAll(_:))
        default: nil
        }
        if let selector {
            UIApplication.shared.sendAction(selector, to: webView, from: nil, for: nil)
        }
    }

    private func insertCSS(id: String, key: Int, css: String) {
        guard let webView = entries[id]?.webView else {
            reportAnswered(id: id, key: key, valueJSON: "null")
            return
        }
        let body = """
        const style = document.createElement("style");
        style.dataset.omfpInjected = "";
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
        """
        webView.callAsyncJavaScript(body, arguments: ["css": css], in: nil, in: .defaultClient) { [weak self] _ in
            Task { @MainActor in
                self?.reportAnswered(id: id, key: key, valueJSON: "null")
            }
        }
    }

    private func findInPage(id: String, key: Int, text: String, forward: Bool, matchCase: Bool, next: Bool) {
        guard let webView = entries[id]?.webView else {
            reportAnswered(id: id, key: key, valueJSON: "null")
            return
        }
        let body = """
        const root = document.body || document.documentElement;
        if (!root) return { matches: 0, active: 0 };
        const clear = () => {
          for (const mark of document.querySelectorAll("mark[data-omfp-find]")) {
            const parent = mark.parentNode;
            if (!parent) continue;
            parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
            parent.normalize();
          }
        };
        const state = (window.__omfpFind ||= { query: "", matchCase: false, index: -1 });
        if (!next || state.query !== text || state.matchCase !== matchCase) {
          clear();
          state.query = text;
          state.matchCase = matchCase;
          state.index = -1;
          const needle = matchCase ? text : text.toLowerCase();
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const nodes = [];
          let n;
          while ((n = walker.nextNode())) {
            const p = n.parentElement;
            if (!p || p.closest("script, style, noscript, textarea, input")) continue;
            nodes.push(n);
          }
          for (const node of nodes) {
            const raw = node.nodeValue || "";
            const hay = matchCase ? raw : raw.toLowerCase();
            let pos = 0;
            let idx = hay.indexOf(needle, pos);
            if (idx === -1) continue;
            const frag = document.createDocumentFragment();
            while (idx !== -1) {
              if (idx > pos) frag.appendChild(document.createTextNode(raw.slice(pos, idx)));
              const mark = document.createElement("mark");
              mark.dataset.omfpFind = "";
              mark.style.cssText = "background:#fde047;color:#111;border-radius:2px;padding:0 1px;";
              mark.textContent = raw.slice(idx, idx + text.length);
              frag.appendChild(mark);
              pos = idx + text.length;
              idx = hay.indexOf(needle, pos);
            }
            if (pos < raw.length) frag.appendChild(document.createTextNode(raw.slice(pos)));
            node.parentNode.replaceChild(frag, node);
          }
        }
        const marks = [...document.querySelectorAll("mark[data-omfp-find]")];
        if (marks.length === 0) return { matches: 0, active: 0 };
        if (state.index < 0) state.index = forward ? 0 : marks.length - 1;
        else state.index = (state.index + (forward ? 1 : -1) + marks.length) % marks.length;
        marks.forEach((m, i) => {
          m.style.background = i === state.index ? "#f97316" : "#fde047";
          m.style.color = i === state.index ? "#fff" : "#111";
        });
        marks[state.index].scrollIntoView({ block: "center", inline: "nearest" });
        return { matches: marks.length, active: state.index + 1 };
        """
        webView.callAsyncJavaScript(
            body,
            arguments: ["text": text, "forward": forward, "matchCase": matchCase, "next": next],
            in: nil,
            in: .defaultClient
        ) { [weak self] result in
            Task { @MainActor in
                switch result {
                case .success(let value):
                    if let dict = value as? [String: Any],
                       let data = try? JSONSerialization.data(withJSONObject: dict),
                       let json = String(data: data, encoding: .utf8) {
                        self?.reportAnswered(id: id, key: key, valueJSON: json)
                    } else {
                        self?.reportAnswered(id: id, key: key, valueJSON: "null")
                    }
                case .failure:
                    self?.reportAnswered(id: id, key: key, valueJSON: "null")
                }
            }
        }
    }

    private func stopFind(id: String) {
        guard let webView = entries[id]?.webView else { return }
        let body = """
        for (const mark of document.querySelectorAll("mark[data-omfp-find]")) {
          const parent = mark.parentNode;
          if (!parent) continue;
          parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
          parent.normalize();
        }
        delete window.__omfpFind;
        """
        webView.callAsyncJavaScript(body, arguments: [:], in: nil, in: .defaultClient, completionHandler: nil)
    }

    // MARK: - Popup Creation (UI-696, UI-698)

    fileprivate func createPopup(
        from opener: GuestEntry,
        configuration: WKWebViewConfiguration,
        url: URL?,
        isLink: Bool
    ) -> WKWebView? {
        guard let openerID = opener.placeholderID else { return nil }

        if !opener.setup.windows {
            if let url, server.allowsGuest(url) {
                opener.webView.load(URLRequest(url: url))
            }
            return nil
        }

        if isLink {
            if let url, server.allowsGuest(url) {
                reportOpened(id: openerID, url: url.absoluteString, userGesture: true, popup: nil)
            }
            return nil
        }

        let targetURL = url?.absoluteString ?? "about:blank"
        if let url, !server.allowsGuest(url) {
            return nil
        }
        let token = UUID().uuidString.lowercased()
        let sharesController = configuration.userContentController === opener.webView.configuration.userContentController
        let child = GuestEntry(
            manager: self,
            placeholderID: nil,
            setup: opener.setup,
            instanceKey: nil,
            popupToken: token,
            requestedURL: targetURL,
            configuration: configuration,
            sharedDeliver: sharesController ? (opener.deliverName, opener.secret) : nil,
            installScripts: !sharesController
        )
        waitingPopups[token] = child
        child.scheduleWaitTimer(seconds: GuestLimits.popupWaitSeconds) { [weak self] in
            guard let self, self.waitingPopups[token] === child else { return }
            self.waitingPopups.removeValue(forKey: token)
            child.teardown()
        }
        reportOpened(id: openerID, url: targetURL, userGesture: true, popup: token)
        return child.webView
    }

    fileprivate func isControllerShared(_ controller: WKUserContentController, excluding entry: GuestEntry) -> Bool {
        let all = Array(entries.values) + Array(keptEntries.values) + Array(waitingPopups.values)
        return all.contains { $0 !== entry && $0.webView.configuration.userContentController === controller }
    }

    fileprivate func entry(for webView: WKWebView) -> GuestEntry? {
        if let found = entries.values.first(where: { $0.webView === webView }) { return found }
        if let found = keptEntries.values.first(where: { $0.webView === webView }) { return found }
        return waitingPopups.values.first(where: { $0.webView === webView })
    }

    fileprivate func entryClosedItself(_ entry: GuestEntry) {
        entry.closed = true
        if let id = entry.placeholderID, entries[id] === entry {
            entries.removeValue(forKey: id)
            reportClosed(id: id)
        }
        if let key = entry.instanceKey, keptEntries[key] === entry {
            keptEntries.removeValue(forKey: key)
        }
        if let token = entry.popupToken, waitingPopups[token] === entry {
            waitingPopups.removeValue(forKey: token)
        }
        entry.teardown()
    }

    // MARK: - Host Reporting

    fileprivate func allowsGuest(_ url: URL) -> Bool {
        server.allowsGuest(url)
    }

    fileprivate func decideGuestNavigation(
        url: URL,
        currentURL: URL?,
        targetIsMainFrame: Bool?,
        isLinkActivated: Bool,
        httpMethod: String?,
        handlesWindows: Bool
    ) -> GuestNavigationDecision {
        server.decideGuestNavigation(
            url: url,
            currentURL: currentURL,
            targetIsMainFrame: targetIsMainFrame,
            isLinkActivated: isLinkActivated,
            httpMethod: httpMethod,
            handlesWindows: handlesWindows
        )
    }

    fileprivate func reportNavigated(id: String, url: String, canGoBack: Bool, canGoForward: Bool) {
        let js = "window.__omfpWebViews?.navigated(\(GuestScripts.jsString(id)), \(GuestScripts.jsString(url)), \(canGoBack), \(canGoForward))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    fileprivate func reportLoaded(id: String) {
        let js = "window.__omfpWebViews?.loaded(\(GuestScripts.jsString(id)))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    fileprivate func reportMessage(id: String, json: String) {
        let js = "window.__omfpWebViews?.message(\(GuestScripts.jsString(id)), \(GuestScripts.jsString(json)))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    fileprivate func reportOpened(id: String, url: String, userGesture: Bool, popup: String?) {
        let popupArg = popup.map(GuestScripts.jsString) ?? "undefined"
        let js = "window.__omfpWebViews?.opened(\(GuestScripts.jsString(id)), \(GuestScripts.jsString(url)), \(userGesture), \(popupArg))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    fileprivate func reportClosed(id: String) {
        let js = "window.__omfpWebViews?.closed(\(GuestScripts.jsString(id)))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    fileprivate func reportFocused(id: String, focused: Bool) {
        let js = "window.__omfpWebViews?.focused(\(GuestScripts.jsString(id)), \(focused))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    fileprivate func reportShortcut(id: String, shortcutID: String) {
        let js = "window.__omfpWebViews?.shortcut(\(GuestScripts.jsString(id)), \(GuestScripts.jsString(shortcutID)))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func reportAnswered(id: String, key: Int, valueJSON: String) {
        let js = "window.__omfpWebViews?.answered(\(GuestScripts.jsString(id)), \(key), \(valueJSON))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func reportFreeze(id: String, dataURL: String) {
        let js = "window.__omfpWebViews?.freeze(\(GuestScripts.jsString(id)), \(GuestScripts.jsString(dataURL)))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func reportThaw(id: String) {
        let js = "window.__omfpWebViews?.thaw(\(GuestScripts.jsString(id)))"
        hostWebView?.evaluateJavaScript(js, completionHandler: nil)
    }
}

extension GuestWebViewManager: WKScriptMessageHandler {
    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == GuestEntry.postHandlerName,
              message.frameInfo.isMainFrame,
              let webView = message.webView,
              let entry = entry(for: webView),
              entry.setup.channel,
              let json = message.body as? String,
              GuestMessage.withinLimit(json)
        else { return }
        entry.receiveGuestPost(json)
    }
}

// MARK: - GuestEntry

@MainActor
private final class GuestEntry: NSObject, WKNavigationDelegate, WKUIDelegate {
    static let postHandlerName = "omfpGuestPost"

    private weak var manager: GuestWebViewManager?
    let webView: GuestWebView
    private(set) var placeholderID: String?
    private(set) var setup: GuestSetup
    var instanceKey: String?
    var popupToken: String?
    var requestedURL: String
    var shortcuts: [GuestShortcut] = []
    var isFrozen = false
    var hasFocus = false
    var closed = false

    let deliverName: String
    let secret: String
    private var heldQueue = HeldMessageQueue()
    private var waitTimer: Timer?
    private var observations: [NSKeyValueObservation] = []
    private var lastReportedLocation: (String, Bool, Bool)?

    init(
        manager: GuestWebViewManager,
        placeholderID: String?,
        setup: GuestSetup,
        instanceKey: String?,
        popupToken: String?,
        requestedURL: String,
        configuration: WKWebViewConfiguration,
        sharedDeliver: (name: String, secret: String)? = nil,
        installScripts: Bool = true
    ) {
        self.manager = manager
        self.placeholderID = placeholderID
        self.setup = setup
        self.instanceKey = instanceKey
        self.popupToken = popupToken
        self.requestedURL = requestedURL
        self.deliverName = sharedDeliver?.name ?? "__omfpDeliver_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        self.secret = sharedDeliver?.secret ?? (UUID().uuidString + UUID().uuidString)
        self.webView = GuestWebView(frame: .zero, configuration: configuration)
        super.init()

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isHidden = true
        #if DEBUG
        webView.isInspectable = true
        #endif

        webView.onFocusChange = { [weak self] focused in
            guard let self else { return }
            self.hasFocus = focused
            if let id = self.placeholderID {
                self.manager?.reportFocused(id: id, focused: focused)
            }
        }
        webView.onShortcutCheck = { [weak self] key in
            guard let self, let id = self.placeholderID, !self.webView.isHidden, !self.isFrozen else { return false }
            let name = Self.webKeyName(for: key)
            let mods = key.modifierFlags
            guard let matched = GuestShortcut.match(
                self.shortcuts,
                key: name,
                ctrl: mods.contains(.control),
                alt: mods.contains(.alternate),
                shift: mods.contains(.shift),
                meta: mods.contains(.command)
            ) else { return false }
            self.manager?.reportShortcut(id: id, shortcutID: matched)
            return true
        }

        if installScripts {
            let ucc = webView.configuration.userContentController
            ucc.removeScriptMessageHandler(forName: Self.postHandlerName)
            ucc.add(WeakScriptMessageHandler(manager), name: Self.postHandlerName)
            installUserScripts(setup)
        }

        // KVO captures both full navigations and SPA pushState / replaceState / hashchange (UI-685).
        observations = [
            webView.observe(\.url, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.emitCurrentLocation() }
            },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.emitCurrentLocation() }
            },
            webView.observe(\.canGoForward, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.emitCurrentLocation() }
            },
        ]
    }

    func bind(placeholderID: String) {
        self.placeholderID = placeholderID
    }

    func unbind() {
        self.placeholderID = nil
    }

    func updateSetupAndReload(_ next: GuestSetup) {
        setup = next
        installUserScripts(next)
        webView.reload()
    }

    func deliver(json: String) {
        guard setup.channel, GuestMessage.withinLimit(json) else { return }
        webView.callAsyncJavaScript(
            "const fn = window[name]; if (typeof fn === 'function') fn(token, payload);",
            arguments: ["name": deliverName, "token": secret, "payload": json],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    func flushHeldMessages() {
        guard let id = placeholderID else { return }
        for json in heldQueue.drain() {
            manager?.reportMessage(id: id, json: json)
        }
    }

    func emitCurrentLocation() {
        guard let id = placeholderID, let url = webView.url?.absoluteString, !url.isEmpty, url != "about:blank" else {
            return
        }
        let next = (url, webView.canGoBack, webView.canGoForward)
        if let last = lastReportedLocation, last == next { return }
        lastReportedLocation = next
        manager?.reportNavigated(id: id, url: next.0, canGoBack: next.1, canGoForward: next.2)
    }

    func scheduleWaitTimer(seconds: TimeInterval, onExpire: @escaping @MainActor () -> Void) {
        cancelWaitTimer()
        waitTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { _ in
            Task { @MainActor in onExpire() }
        }
    }

    func cancelWaitTimer() {
        waitTimer?.invalidate()
        waitTimer = nil
    }

    func receiveGuestPost(_ json: String) {
        if let id = placeholderID {
            manager?.reportMessage(id: id, json: json)
        } else {
            heldQueue.enqueue(json, boundedCount: instanceKey != nil)
        }
    }

    func teardown() {
        cancelWaitTimer()
        observations.removeAll()
        webView.onFocusChange = nil
        webView.onShortcutCheck = nil
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        let ucc = webView.configuration.userContentController
        if manager?.isControllerShared(ucc, excluding: self) != true {
            ucc.removeAllUserScripts()
            ucc.removeScriptMessageHandler(forName: Self.postHandlerName)
        }
        webView.stopLoading()
        webView.removeFromSuperview()
    }

    private func installUserScripts(_ setup: GuestSetup) {
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        if setup.channel {
            let bootstrap = GuestScripts.channelBootstrap(
                handlerName: Self.postHandlerName, deliverName: deliverName, secret: secret
            )
            ucc.addUserScript(WKUserScript(source: bootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        for script in setup.scripts {
            ucc.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url, let manager else { return .cancel }
        let decision = manager.decideGuestNavigation(
            url: url,
            currentURL: webView.url,
            targetIsMainFrame: action.targetFrame?.isMainFrame,
            isLinkActivated: action.navigationType == .linkActivated,
            httpMethod: action.request.httpMethod,
            handlesWindows: setup.windows
        )
        switch decision {
        case .allow:
            return .allow
        case .loadInPlace:
            webView.load(action.request)
            return .cancel
        case .openNewBuffer:
            if let id = placeholderID {
                manager.reportOpened(id: id, url: url.absoluteString, userGesture: true, popup: nil)
            } else {
                webView.load(action.request)
            }
            return .cancel
        case .cancel:
            guestLog.notice("refused guest navigation to \(url.scheme ?? "none", privacy: .public)")
            return .cancel
        }
    }

    func webView(_: WKWebView, didFinish _: WKNavigation!) {
        emitCurrentLocation()
        if let id = placeholderID, webView.url?.absoluteString != "about:blank" {
            manager?.reportLoaded(id: id)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guestLog.notice("guest web content process terminated; reloading")
        webView.reload()
    }

    // MARK: - WKUIDelegate

    func webView(
        _: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures _: WKWindowFeatures
    ) -> WKWebView? {
        manager?.createPopup(
            from: self,
            configuration: configuration,
            url: action.request.url,
            isLink: action.navigationType == .linkActivated
        )
    }

    func webViewDidClose(_: WKWebView) {
        manager?.entryClosedItself(self)
    }

    func webView(
        _: WKWebView, decideMediaCapturePermissionsFor _: WKSecurityOrigin, initiatedBy _: WKFrameInfo,
        type _: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        // Ask the user interactively for secure third-party origins; never silently inherit OMFP's grant.
        manager?.selected == true ? .prompt : .deny
    }

    private static func webKeyName(for key: UIKey) -> String {
        switch key.keyCode {
        case .keyboardEscape: "Escape"
        case .keyboardReturnOrEnter: "Enter"
        case .keyboardTab: "Tab"
        case .keyboardDeleteOrBackspace: "Backspace"
        case .keyboardDeleteForward: "Delete"
        case .keyboardUpArrow: "ArrowUp"
        case .keyboardDownArrow: "ArrowDown"
        case .keyboardLeftArrow: "ArrowLeft"
        case .keyboardRightArrow: "ArrowRight"
        case .keyboardHome: "Home"
        case .keyboardEnd: "End"
        case .keyboardPageUp: "PageUp"
        case .keyboardPageDown: "PageDown"
        case .keyboardSpacebar: " "
        default: key.charactersIgnoringModifiers
        }
    }
}
