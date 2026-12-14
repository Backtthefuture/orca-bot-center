import AppKit
import Foundation
import WebKit

// MARK: - Constants & Models

let kAppBundleId = "com.backtthefuture.bot-command-center-float"
let kControlNotification = Notification.Name("com.backtthefuture.bot-command-center-float.control")
let kDefaultFloatWidth: CGFloat = 318
let kDefaultFloatHeight: CGFloat = 568
let kMinFloatWidth: CGFloat = 272
let kMaxFloatWidth: CGFloat = 440
let kMinFloatHeight: CGFloat = 380
let kMaxFloatHeight: CGFloat = 860
let kMiniWidth: CGFloat = 60
let kDefaultMiniHeight: CGFloat = 340
let kMiniSearchWidth: CGFloat = 318
let kMiniSearchHeight: CGFloat = 420

struct BridgeInfo: Codable, Equatable {
    let version: Int
    let port: Int
    let token: String
    let pid: Int?
    let orcaAppPath: String?
    let updatedAt: Double?
}

struct LaunchOptions {
    var modeOverride: String?
    var themeOverride: String?
    var windowIdFile: String?
}

func parseLaunchOptions() -> LaunchOptions {
    var opts = LaunchOptions()
    let args = CommandLine.arguments
    var i = 1
    while i < args.count {
        let arg = args[i]
        if arg == "--mode", i + 1 < args.count {
            opts.modeOverride = args[i + 1]
            i += 2
        } else if arg == "--theme", i + 1 < args.count {
            opts.themeOverride = args[i + 1]
            i += 2
        } else if arg == "--window-id-file", i + 1 < args.count {
            opts.windowIdFile = args[i + 1]
            i += 2
        } else {
            i += 1
        }
    }
    return opts
}

// MARK: - Custom URL Scheme Handler (serves Resources/web/ with clean ES module support)

final class LocalWebSchemeHandler: NSObject, WKURLSchemeHandler {
    private let webRoot: URL

    init(webRoot: URL) {
        self.webRoot = webRoot.standardizedFileURL
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(NSError(domain: "BCCScheme", code: 400))
            return
        }
        var relPath = url.path
        if relPath.isEmpty || relPath == "/" {
            relPath = "/index.html"
        }
        while relPath.hasPrefix("/") {
            relPath.removeFirst()
        }
        if relPath.contains("..") {
            urlSchemeTask.didFailWithError(NSError(domain: "BCCScheme", code: 403))
            return
        }
        let fileUrl = webRoot.appendingPathComponent(relPath).standardizedFileURL
        guard fileUrl.path.hasPrefix(webRoot.path),
              let data = try? Data(contentsOf: fileUrl) else {
            urlSchemeTask.didFailWithError(NSError(domain: "BCCScheme", code: 404))
            return
        }

        let mimeType: String
        switch fileUrl.pathExtension.lowercased() {
        case "html": mimeType = "text/html; charset=utf-8"
        case "css": mimeType = "text/css; charset=utf-8"
        case "js", "mjs": mimeType = "application/javascript; charset=utf-8"
        case "svg": mimeType = "image/svg+xml"
        case "png": mimeType = "image/png"
        case "webp": mimeType = "image/webp"
        case "json": mimeType = "application/json; charset=utf-8"
        default: mimeType = "application/octet-stream"
        }

        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": mimeType,
                "Content-Length": "\(data.count)",
                "Cache-Control": "no-store"
            ]
        )!
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}

// MARK: - Floating NSPanel Subclass

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

// MARK: - Localhost Bridge HTTP & SSE Client

final class BridgeClient: NSObject, URLSessionDataDelegate {
    private let discoveryURL: URL
    private let session: URLSession
    private var sseSession: URLSession?
    private var sseTask: URLSessionDataTask?
    private var sseBridge: BridgeInfo?
    private var sseBuffer = Data()
    private var reconnectWorkItem: DispatchWorkItem?
    private var retryDelay: TimeInterval = 1.0
    private var stopped = false

    private(set) var currentBridge: BridgeInfo?

    var onSSEEvent: ((String, Data) -> Void)?
    var onDisconnected: ((String) -> Void)?
    var onConnected: ((BridgeInfo) -> Void)?

    init(discoveryURL: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".orca")
        .appendingPathComponent("bot-command-center-bridge.json")) {
        self.discoveryURL = discoveryURL
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 8
        cfg.timeoutIntervalForResource = 12
        cfg.httpShouldSetCookies = false
        // Confine discovery, reconnects and all URLSession callbacks to
        // the main queue. The HTTP transfer itself runs asynchronously.
        self.session = URLSession(configuration: cfg, delegate: nil, delegateQueue: .main)
        super.init()
    }

    private func loadDiscovery() -> BridgeInfo? {
        guard let data = try? Data(contentsOf: discoveryURL),
              let info = try? JSONDecoder().decode(BridgeInfo.self, from: data),
              info.version == 1,
              (1...65535).contains(info.port),
              !info.token.isEmpty else {
            return nil
        }
        currentBridge = info
        return info
    }

    private func invalidate(_ info: BridgeInfo?) {
        // A late failure from a retired worker must not invalidate its successor.
        if currentBridge == info { currentBridge = nil }
    }

    func fetchSnapshot(force: Bool, avatarAssetsHash: String?, completion: @escaping (Result<Data, Error>) -> Void) {
        let query = force ? "?force=1" : (avatarAssetsHash.map { "?avatarAssetsHash=\($0)" } ?? "")
        request(path: "/snapshot\(query)", completion: completion)
    }

    func postJSON(path: String, body: [String: Any], completion: @escaping (Result<Data, Error>) -> Void) {
        guard let data = try? JSONSerialization.data(withJSONObject: body) else {
            completion(.failure(NSError(domain: "BCCBridge", code: 2)))
            return
        }
        request(path: path, body: data, completion: completion)
    }

    private func request(path: String, body: Data? = nil, mayRetry: Bool = true,
                         completion: @escaping (Result<Data, Error>) -> Void) {
        guard let info = currentBridge ?? loadDiscovery(),
              let url = URL(string: "http://127.0.0.1:\(info.port)\(path)") else {
            completion(.failure(NSError(domain: "BCCBridge", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "未检测到 Orca 中的「Bot 指挥台」本地桥接，请确认 Orca 正在运行且已启用插件。"
            ])))
            return
        }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(info.token)", forHTTPHeaderField: "Authorization")
        if let body = body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }

        session.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self else { return }
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            if code == 401 || error != nil {
                self.invalidate(info)
                // Never replay an ambiguous POST (e.g. a lost response after
                // workspace.open). A refusal or a 401 cannot have executed it.
                let safeToRetry = body == nil || code == 401 || (error as? URLError)?.code == .cannotConnectToHost
                if mayRetry, let fresh = self.currentBridge ?? self.loadDiscovery(),
                   (fresh.port != info.port || fresh.token != info.token), safeToRetry {
                    self.request(path: path, body: body, mayRetry: false, completion: completion)
                    return
                }
            }
            if let error = error {
                completion(.failure(error))
                return
            }
            guard code == 200, let data = data else {
                completion(.failure(NSError(domain: "BCCBridge", code: code, userInfo: [
                    NSLocalizedDescriptionKey: "连接 Orca 本地桥接失败（HTTP \(code)），请刷新重试。"
                ])))
                return
            }
            completion(.success(data))
        }.resume()
    }

    func startEventStream() {
        stopped = false
        reconnectWorkItem?.cancel()
        connectSSE()
    }

    func stop() {
        stopped = true
        reconnectWorkItem?.cancel()
        sseTask?.cancel()
        sseSession?.invalidateAndCancel()
        sseSession = nil
    }

    private func connectSSE() {
        guard !stopped else { return }
        sseTask?.cancel()
        sseTask = nil
        sseSession?.invalidateAndCancel()
        sseBuffer.removeAll(keepingCapacity: true)

        guard let info = currentBridge ?? loadDiscovery(),
              let url = URL(string: "http://127.0.0.1:\(info.port)/events?snapshot=1&client=float") else {
            DispatchQueue.main.async { [weak self] in
                self?.onDisconnected?("等待 Orca 中的「Bot 指挥台」插件启动…")
            }
            scheduleReconnect()
            return
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 300
        cfg.timeoutIntervalForResource = 0
        cfg.httpShouldSetCookies = false
        let newSession = URLSession(configuration: cfg, delegate: self, delegateQueue: .main)
        self.sseBridge = info
        self.sseSession = newSession

        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("Bearer \(info.token)", forHTTPHeaderField: "Authorization")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let task = newSession.dataTask(with: req)
        self.sseTask = task
        task.resume()
    }

    private func scheduleReconnect() {
        guard !stopped else { return }
        let delay = retryDelay
        retryDelay = min(retryDelay * 1.6, 5.0)
        reconnectWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.reconnectWorkItem = nil
            self?.connectSSE()
        }
        reconnectWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard !stopped, dataTask === sseTask else {
            completionHandler(.cancel)
            return
        }
        if let http = response as? HTTPURLResponse, http.statusCode == 200 {
            retryDelay = 1.0
            if let info = sseBridge { onConnected?(info) }
            completionHandler(.allow)
        } else {
            if (response as? HTTPURLResponse)?.statusCode == 401 { invalidate(sseBridge) }
            sseTask = nil
            completionHandler(.cancel)
            onDisconnected?("与 Orca 的本地连接已断开，正在重连…")
            scheduleReconnect()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !stopped, dataTask === sseTask else { return }
        sseBuffer.append(data)
        let sep = Data("\n\n".utf8)
        while let range = sseBuffer.range(of: sep) {
            let chunk = sseBuffer.subdata(in: 0..<range.lowerBound)
            sseBuffer.removeSubrange(0..<range.upperBound)
            parseSSEChunk(chunk)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !stopped, task === sseTask else { return }
        sseTask = nil
        invalidate(sseBridge)
        onDisconnected?("与 Orca 的本地连接已断开，正在重连…")
        scheduleReconnect()
    }

    private func parseSSEChunk(_ data: Data) {
        guard let text = String(data: data, encoding: .utf8) else { return }
        var eventName = "message"
        var dataLines: [String] = []
        for rawLine in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine).trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty || line.hasPrefix(":") { continue }
            if line.hasPrefix("event:") {
                eventName = line.dropFirst("event:".count).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:") {
                dataLines.append(line.dropFirst("data:".count).trimmingCharacters(in: .whitespaces))
            }
        }
        guard !dataLines.isEmpty else { return }
        let payloadStr = dataLines.joined(separator: "\n")
        if let payloadData = payloadStr.data(using: .utf8) {
            onSSEEvent?(eventName, payloadData)
        }
    }
}

// MARK: - Main Application Controller

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler {
    private let options: LaunchOptions
    private let defaults: UserDefaults
    private let bridge: BridgeClient

    private var panel: FloatingPanel!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private var appearanceObservation: NSKeyValueObservation?
    private var pollTimer: Timer?

    private var mode: String = "float" // "float" | "mini"
    private var pinned: Bool = true
    private var themePref: String = "system" // "system" | "dark" | "light"
    private var isSearchExpandedFromMini: Bool = false
    private var miniHeight: CGFloat = kDefaultMiniHeight
    private var savedFloatSize = NSSize(width: kDefaultFloatWidth, height: kDefaultFloatHeight)
    private var webReady = false
    private var latestOrcaAppPath: String?
    private var cachedOrcaApp: NSRunningApplication?
    private var lastSnapshotAt: Date?
    private var avatarAssetsHash: String?
    private var fetchingSnapshot = false
    private var suppressFrameSave = false

    private var pinMenuItem: NSMenuItem?
    private var modeMenuItem: NSMenuItem?
    private var themeSystemMenuItem: NSMenuItem?
    private var themeLightMenuItem: NSMenuItem?
    private var themeDarkMenuItem: NSMenuItem?

    init(options: LaunchOptions, defaults: UserDefaults = .standard, bridge: BridgeClient = BridgeClient()) {
        self.options = options
        self.defaults = defaults
        self.bridge = bridge
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let panel = prepareFloatingPanel()
        setupMainMenu()
        setupStatusBarItem()
        observeSystemAppearance()
        observeRemoteControl()

        if options.modeOverride == "float" {
            persistPreferences()
            showAndFocusWindow()
        } else {
            panel.orderFrontRegardless()
        }
        writeWindowIdIfRequested()
        // The worker already polls every 30s. Fetch only when its stream
        // has missed an update, with headroom for the roster's own latency.
        pollTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            guard let self = self, self.webReady else { return }
            if let last = self.lastSnapshotAt, Date().timeIntervalSince(last) < 45 { return }
            self.fetchAndPushSnapshot(force: false)
        }
    }

    // Launch Services sends reopen instead of forwarding --args to an
    // already running app. This also covers clicks during SSE reconnects.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if panel != nil { expandAndFocusWindow() }
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.invalidate()
        bridge.stop()
        appearanceObservation?.invalidate()
        DistributedNotificationCenter.default().removeObserver(self)
    }

    // MARK: - Preferences

    private func restorePreferences() {
        if let savedMode = defaults.string(forKey: "mode"), (savedMode == "float" || savedMode == "mini") {
            mode = savedMode
        }
        if defaults.object(forKey: "pinned") != nil {
            pinned = defaults.bool(forKey: "pinned")
        }
        if let savedTheme = defaults.string(forKey: "themePref"), ["system", "dark", "light"].contains(savedTheme) {
            themePref = savedTheme
        }
        let fw = defaults.double(forKey: "floatWidth")
        let fh = defaults.double(forKey: "floatHeight")
        if fw >= Double(kMinFloatWidth) && fw <= Double(kMaxFloatWidth) {
            savedFloatSize.width = CGFloat(fw)
        }
        if fh >= Double(kMinFloatHeight) && fh <= Double(kMaxFloatHeight) {
            savedFloatSize.height = CGFloat(fh)
        }

        if let ovMode = options.modeOverride, (ovMode == "float" || ovMode == "mini") {
            mode = ovMode
        }
        if let ovTheme = options.themeOverride, ["system", "dark", "light"].contains(ovTheme) {
            themePref = ovTheme
        }
    }

    private func persistPreferences() {
        defaults.set(mode, forKey: "mode")
        defaults.set(pinned, forKey: "pinned")
        defaults.set(themePref, forKey: "themePref")
        defaults.set(Double(savedFloatSize.width), forKey: "floatWidth")
        defaults.set(Double(savedFloatSize.height), forKey: "floatHeight")
    }

    private func persistWindowAnchor(_ frame: NSRect) {
        guard !suppressFrameSave else { return }
        defaults.set(Double(frame.maxX), forKey: "anchorRightX")
        defaults.set(Double(frame.maxY), forKey: "anchorTopY")
        if mode == "float" && !isSearchExpandedFromMini {
            savedFloatSize = frame.size
            defaults.set(Double(frame.width), forKey: "floatWidth")
            defaults.set(Double(frame.height), forKey: "floatHeight")
        }
    }

    // MARK: - Main Edit Menu (so ⌘C / ⌘V / ⌘A work inside Quick Search)

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关闭小窗", action: #selector(quitApp), keyEquivalent: "w").target = self
        appMenu.addItem(withTitle: "退出 Bot指挥台小窗", action: #selector(quitApp), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }

    // MARK: - Menu Bar Tray Item

    private func setupStatusBarItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = statusItem.button {
            if let img = NSImage(systemSymbolName: "square.grid.2x2.fill", accessibilityDescription: "Bot 指挥台") {
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "Bot"
            }
            btn.toolTip = "Bot 指挥台 · 独立小窗"
        }

        let menu = NSMenu()
        menu.addItem(withTitle: "显示 / 聚焦小窗", action: #selector(showAndFocusWindow), keyEquivalent: "")
        menu.addItem(withTitle: "快速查找 (⌘K)", action: #selector(triggerQuickSearchFromMenu), keyEquivalent: "k")
        menu.addItem(NSMenuItem.separator())

        let modeItem = NSMenuItem(title: "切换为迷你头像条", action: #selector(toggleModeFromMenu), keyEquivalent: "m")
        modeMenuItem = modeItem
        menu.addItem(modeItem)

        let pinItem = NSMenuItem(title: "始终置顶", action: #selector(togglePinnedFromMenu), keyEquivalent: "")
        pinMenuItem = pinItem
        menu.addItem(pinItem)

        let themeMenu = NSMenu()
        let tSys = NSMenuItem(title: "跟随系统（自动深浅）", action: #selector(setThemeSystem), keyEquivalent: "")
        let tLight = NSMenuItem(title: "宣纸白（浅色）", action: #selector(setThemeLight), keyEquivalent: "")
        let tDark = NSMenuItem(title: "深海夜（深色）", action: #selector(setThemeDark), keyEquivalent: "")
        themeSystemMenuItem = tSys
        themeLightMenuItem = tLight
        themeDarkMenuItem = tDark
        themeMenu.addItem(tSys)
        themeMenu.addItem(tLight)
        themeMenu.addItem(tDark)
        let themeRoot = NSMenuItem(title: "外观主题", action: nil, keyEquivalent: "")
        themeRoot.submenu = themeMenu
        menu.addItem(themeRoot)

        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "刷新 Bot 状态", action: #selector(refreshFromMenu), keyEquivalent: "r")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "退出 Bot指挥台小窗", action: #selector(quitApp), keyEquivalent: "q")

        statusItem.menu = menu
        syncMenuStates()
    }

    private func syncMenuStates() {
        pinMenuItem?.state = pinned ? .on : .off
        modeMenuItem?.title = mode == "mini" ? "展开为独立小窗" : "收起为迷你头像条"
        themeSystemMenuItem?.state = themePref == "system" ? .on : .off
        themeLightMenuItem?.state = themePref == "light" ? .on : .off
        themeDarkMenuItem?.state = themePref == "dark" ? .on : .off
    }

    // MARK: - Floating Panel & WKWebView

    private func initialPanelFrame() -> NSRect {
        let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let size = mode == "mini"
            ? NSSize(width: kMiniWidth, height: miniHeight)
            : savedFloatSize

        let savedRight = defaults.object(forKey: "anchorRightX") != nil
            ? CGFloat(defaults.double(forKey: "anchorRightX"))
            : visible.maxX - 18
        let savedTop = defaults.object(forKey: "anchorTopY") != nil
            ? CGFloat(defaults.double(forKey: "anchorTopY"))
            : visible.maxY - 24

        let raw = NSRect(x: savedRight - size.width, y: savedTop - size.height, width: size.width, height: size.height)
        return clampFrameToVisibleScreen(raw)
    }

    private func clampFrameToVisibleScreen(_ rect: NSRect) -> NSRect {
        let targetScreen = NSScreen.screens.first(where: { $0.frame.intersects(rect) }) ?? NSScreen.main ?? NSScreen.screens.first
        guard let visible = targetScreen?.visibleFrame else { return rect }
        var out = rect
        out.size.width = min(out.size.width, visible.width - 16)
        out.size.height = min(out.size.height, visible.height - 16)
        if out.maxX > visible.maxX - 6 { out.origin.x = visible.maxX - 6 - out.width }
        if out.minX < visible.minX + 6 { out.origin.x = visible.minX + 6 }
        if out.maxY > visible.maxY - 6 { out.origin.y = visible.maxY - 6 - out.height }
        if out.minY < visible.minY + 6 { out.origin.y = visible.minY + 6 }
        return out
    }

    func prepareFloatingPanel() -> FloatingPanel {
        restorePreferences()
        setupBridgeCallbacks()
        let frame = initialPanelFrame()
        let style: NSWindow.StyleMask = mode == "mini"
            ? [.nonactivatingPanel, .borderless]
            : [.nonactivatingPanel, .borderless, .resizable]

        panel = FloatingPanel(contentRect: frame, styleMask: style, backing: .buffered, defer: false)
        panel.delegate = self
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = false
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.level = pinned ? .floating : .normal
        panel.minSize = mode == "mini" ? NSSize(width: kMiniWidth, height: 180)
            : NSSize(width: kMinFloatWidth, height: kMinFloatHeight)
        panel.maxSize = mode == "mini" ? NSSize(width: kMiniWidth, height: 600)
            : NSSize(width: kMaxFloatWidth, height: kMaxFloatHeight)
        panel.title = "Bot 指挥台"

        let container = NSView(frame: NSRect(origin: .zero, size: frame.size))
        container.autoresizingMask = [.width, .height]
        container.wantsLayer = true
        container.layer?.cornerRadius = mode == "mini" ? 18 : 14
        container.layer?.masksToBounds = true
        panel.contentView = container

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "bcc")
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let webRoot = resolveWebResourcesURL()
        let schemeHandler = LocalWebSchemeHandler(webRoot: webRoot)
        config.setURLSchemeHandler(schemeHandler, forURLScheme: "bcc-app")

        webView = WKWebView(frame: container.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        container.addSubview(webView)

        if let url = URL(string: "bcc-app://local/index.html") {
            webView.load(URLRequest(url: url))
        }
        return panel
    }

    private func resolveWebResourcesURL() -> URL {
        if let bundleRes = Bundle.main.resourceURL?.appendingPathComponent("web"),
           FileManager.default.fileExists(atPath: bundleRes.appendingPathComponent("index.html").path) {
            return bundleRes
        }
        // Fallback when running unbundled binary from repo
        let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        return cwd.appendingPathComponent("web")
    }

    private func writeWindowIdIfRequested() {
        guard let path = options.windowIdFile, !path.isEmpty else { return }
        let content = "\(panel.windowNumber)\n"
        try? content.write(toFile: path, atomically: true, encoding: .utf8)
    }

    // MARK: - Window Geometry & Mode Switching (Right-Edge Anchored)

    private func applyModeGeometry(animated: Bool = true) {
        suppressFrameSave = true
        defer { suppressFrameSave = false }

        let oldFrame = panel.frame
        let targetSize: NSSize
        let cornerRadius: CGFloat
        let resizable: Bool

        if mode == "mini" && !isSearchExpandedFromMini {
            targetSize = NSSize(width: kMiniWidth, height: miniHeight)
            cornerRadius = 18
            resizable = false
            panel.minSize = NSSize(width: kMiniWidth, height: 180)
            panel.maxSize = NSSize(width: kMiniWidth, height: 600)
        } else if mode == "mini" && isSearchExpandedFromMini {
            targetSize = NSSize(width: kMiniSearchWidth, height: kMiniSearchHeight)
            cornerRadius = 14
            resizable = false
            panel.minSize = NSSize(width: kMinFloatWidth, height: 320)
            panel.maxSize = NSSize(width: kMaxFloatWidth, height: kMaxFloatHeight)
        } else {
            targetSize = savedFloatSize
            cornerRadius = 14
            resizable = true
            panel.minSize = NSSize(width: kMinFloatWidth, height: kMinFloatHeight)
            panel.maxSize = NSSize(width: kMaxFloatWidth, height: kMaxFloatHeight)
        }

        if resizable {
            panel.styleMask.insert(.resizable)
        } else {
            panel.styleMask.remove(.resizable)
        }

        // Keep right edge and top edge anchored so switching never jumps away.
        let desired = NSRect(
            x: oldFrame.maxX - targetSize.width,
            y: oldFrame.maxY - targetSize.height,
            width: targetSize.width,
            height: targetSize.height
        )
        let clamped = clampFrameToVisibleScreen(desired)
        panel.contentView?.layer?.cornerRadius = cornerRadius
        panel.setFrame(clamped, display: true, animate: animated)
        panel.invalidateShadow()
    }

    func windowDidMove(_ notification: Notification) {
        persistWindowAnchor(panel.frame)
    }

    func windowDidResize(_ notification: Notification) {
        persistWindowAnchor(panel.frame)
    }

    // MARK: - System Appearance Tracking

    private func currentSystemTheme() -> String {
        let match = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])
        return match == .aqua ? "light" : "dark"
    }

    private func observeSystemAppearance() {
        appearanceObservation = NSApp.observe(\.effectiveAppearance, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async {
                self?.pushSystemTheme()
            }
        }
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleAppleThemeChange),
            name: Notification.Name("AppleInterfaceThemeChangedNotification"),
            object: nil
        )
    }

    @objc private func handleAppleThemeChange() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            self?.pushSystemTheme()
        }
    }

    private func pushSystemTheme() {
        sendToWeb(["type": "systemTheme", "systemTheme": currentSystemTheme()])
    }

    // MARK: - Single-Instance & Remote Control

    private func observeRemoteControl() {
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleRemoteControl(_:)),
            name: kControlNotification,
            object: nil
        )
    }

    private func activateSelf() {
        if #available(macOS 14.0, *) {
            NSApp.activate()
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    @objc private func handleRemoteControl(_ note: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let info = note.userInfo ?? [:]
            if let m = info["mode"] as? String, (m == "float" || m == "mini") {
                if m == "float" {
                    self.expandAndFocusWindow()
                } else {
                    self.setMode(m, notifyWeb: true)
                }
            }
            if let t = info["theme"] as? String, ["system", "dark", "light"].contains(t) {
                self.themePref = t
                self.persistPreferences()
                self.syncMenuStates()
                self.sendToWeb(["type": "setConfig", "themePref": t])
            }
            if let action = info["action"] as? String {
                if action == "search" {
                    self.triggerQuickSearchFromMenu()
                    if let capturePath = info["capturePath"] as? String, !capturePath.isEmpty {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
                            self?.captureWebSnapshot(to: capturePath)
                        }
                    }
                    return
                }
                if action == "closeSearch" {
                    self.webView.evaluateJavaScript("document.querySelector('[data-action=\"close-search\"]')?.click();", completionHandler: nil)
                }
                if action == "expandFirstGroup" {
                    self.webView.evaluateJavaScript("document.querySelector('[data-toggle-group]')?.click();", completionHandler: nil)
                }
                if action == "quit" {
                    self.quitApp()
                    return
                }
            }
            if let capturePath = info["capturePath"] as? String, !capturePath.isEmpty {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
                    self?.captureWebSnapshot(to: capturePath)
                }
            }
            self.panel.orderFrontRegardless()
        }
    }

    private func captureWebSnapshot(to path: String) {
        let cfg = WKSnapshotConfiguration()
        cfg.rect = webView.bounds
        cfg.afterScreenUpdates = true
        webView.takeSnapshot(with: cfg) { image, _ in
            guard let image = image,
                  let tiff = image.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else {
                return
            }
            let url = URL(fileURLWithPath: path)
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? png.write(to: url)
        }
    }

    // MARK: - Bridge Wiring & Orca Activation

    private func setupBridgeCallbacks() {
        bridge.onConnected = { [weak self] info in
            self?.latestOrcaAppPath = info.orcaAppPath
        }

        bridge.onDisconnected = { [weak self] msg in
            self?.sendToWeb(["type": "bridgeDisconnected", "message": msg])
        }

        bridge.onSSEEvent = { [weak self] eventName, payloadData in
            guard let self = self,
                  let obj = try? JSONSerialization.jsonObject(with: payloadData) as? [String: Any] else {
                return
            }
            if eventName == "snapshot" {
                self.pushSnapshot(obj)
            } else if eventName == "control", obj["action"] as? String == "expand" {
                self.expandAndFocusWindow()
            } else if eventName == "workspace" {
                var msg = obj
                msg["type"] = "workspace"
                self.sendToWeb(msg)
            }
        }
    }

    private func pushSnapshot(_ obj: [String: Any]) {
        guard let snapshot = obj["snapshot"] as? [String: Any] else { return }
        if let appPath = obj["orcaAppPath"] as? String, !appPath.isEmpty {
            latestOrcaAppPath = appPath
        }
        lastSnapshotAt = Date()
        if snapshot["avatarAssets"] != nil {
            avatarAssetsHash = snapshot["avatarAssetsHash"] as? String
        }
        var msg = obj
        msg["type"] = "snapshot"
        sendToWeb(msg)
    }

    private func fetchAndPushSnapshot(force: Bool) {
        guard !fetchingSnapshot else { return }
        fetchingSnapshot = true
        bridge.fetchSnapshot(force: force, avatarAssetsHash: avatarAssetsHash) { [weak self] result in
            guard let self = self else { return }
            self.fetchingSnapshot = false
            switch result {
            case .success(let data):
                if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    self.pushSnapshot(obj)
                }
            case .failure(let err):
                self.sendToWeb(["type": "bridgeDisconnected", "message": err.localizedDescription])
            }
        }
    }

    private func activateOrcaApp() {
        let expectedPath = bridge.currentBridge?.orcaAppPath ?? latestOrcaAppPath
        if cachedOrcaApp == nil || cachedOrcaApp?.isTerminated == true ||
           (expectedPath != nil && cachedOrcaApp?.bundleURL?.path != expectedPath) {
            let running = NSWorkspace.shared.runningApplications
            let exact = expectedPath.flatMap { path in running.first { $0.bundleURL?.path == path } }
            cachedOrcaApp = exact ?? running.first { app in
                guard app.activationPolicy == .regular, app.bundleIdentifier != kAppBundleId else { return false }
                let name = app.localizedName ?? ""
                return name == "Orca" || name.hasPrefix("Orca ") || app.bundleIdentifier?.lowercased().contains("orca") == true
            }
        }
        guard let orcaApp = cachedOrcaApp, !orcaApp.isTerminated else { return }
        if #available(macOS 14.0, *) {
            orcaApp.activate()
        } else {
            orcaApp.activate(options: [.activateIgnoringOtherApps])
        }
    }

    // MARK: - WKScriptMessageHandler (JS -> Native)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }

        switch type {
        case "ready":
            webReady = true
            sendToWeb([
                "type": "init",
                "mode": mode,
                "pinned": pinned,
                "themePref": themePref,
                "systemTheme": currentSystemTheme()
            ])
            // Subscribe only when JS can consume the stream's full first frame.
            avatarAssetsHash = nil
            lastSnapshotAt = nil
            bridge.startEventStream()

        case "closeWindow":
            quitApp()

        case "startDrag":
            if let event = NSApp.currentEvent, event.type == .leftMouseDown {
                panel.performDrag(with: event)
            }

        case "setPinned":
            if let nextPinned = body["pinned"] as? Bool {
                pinned = nextPinned
                panel.level = pinned ? .floating : .normal
                persistPreferences()
                syncMenuStates()
            }

        case "setThemePref":
            if let nextTheme = body["themePref"] as? String, ["system", "dark", "light"].contains(nextTheme) {
                themePref = nextTheme
                persistPreferences()
                syncMenuStates()
            }

        case "setMode":
            if let nextMode = body["mode"] as? String, (nextMode == "float" || nextMode == "mini") {
                setMode(nextMode, notifyWeb: false)
            }

        case "miniHeight":
            if let h = body["height"] as? Double {
                let clampedH = max(216, min(520, CGFloat(h)))
                if abs(clampedH - miniHeight) > 2 {
                    miniHeight = clampedH
                    if mode == "mini" && !isSearchExpandedFromMini {
                        applyModeGeometry(animated: false)
                    }
                }
            }

        case "setSearchOpen":
            if let open = body["open"] as? Bool {
                if open {
                    if mode == "mini" {
                        isSearchExpandedFromMini = true
                        applyModeGeometry(animated: true)
                    }
                    activateSelf()
                    panel.makeKeyAndOrderFront(nil)
                } else if isSearchExpandedFromMini {
                    isSearchExpandedFromMini = false
                    applyModeGeometry(animated: true)
                }
            }

        case "refresh":
            if body["fullAssets"] as? Bool == true { avatarAssetsHash = nil }
            let force = (body["force"] as? Bool) ?? true
            fetchAndPushSnapshot(force: force)

        case "openGroup", "openBot":
            guard let payload = body["payload"] as? [String: Any],
                  let seq = body["openRequestSeq"] as? Int else { return }
            let path = type == "openGroup" ? "/open-group" : "/open-chat"
            bridge.postJSON(path: path, body: payload) { [weak self] result in
                self?.handleOpenResponse(result, seq: seq)
            }
            // Begin AppKit activation while URLSession is performing the jump.
            activateOrcaApp()

        default:
            break
        }
    }

    private func handleOpenResponse(_ result: Result<Data, Error>, seq: Int) {
        var message: [String: Any]
        switch result {
        case .success(let data):
            message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                ?? ["ok": false, "message": "Orca 返回了无法解析的响应。"]
        case .failure(let err):
            message = ["ok": false, "message": err.localizedDescription]
        }
        message["type"] = "openResult"
        message["openRequestSeq"] = seq
        sendToWeb(message)
    }

    private func setMode(_ nextMode: String, notifyWeb: Bool, animated: Bool = true) {
        if mode == "float" && nextMode == "mini" && !isSearchExpandedFromMini {
            savedFloatSize = panel.frame.size
        }
        mode = nextMode
        isSearchExpandedFromMini = false
        persistPreferences()
        syncMenuStates()
        applyModeGeometry(animated: animated)
        if notifyWeb {
            sendToWeb(["type": "setConfig", "mode": mode])
        }
    }

    private func sendToWeb(_ dict: [String: Any]) {
        guard webReady,
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let jsonStr = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.__bccReceive && window.__bccReceive(\(jsonStr));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Menu Actions

    private func expandAndFocusWindow() {
        setMode("float", notifyWeb: true, animated: false)
        showAndFocusWindow()
    }

    @objc private func showAndFocusWindow() {
        if panel.isMiniaturized { panel.deminiaturize(nil) }
        activateSelf()
        panel.makeKeyAndOrderFront(nil)
        panel.orderFrontRegardless()
    }

    @objc private func triggerQuickSearchFromMenu() {
        activateSelf()
        panel.makeKeyAndOrderFront(nil)
        sendToWeb(["type": "openSearch"])
    }

    @objc private func toggleModeFromMenu() {
        setMode(mode == "mini" ? "float" : "mini", notifyWeb: true)
    }

    @objc private func togglePinnedFromMenu() {
        pinned = !pinned
        panel.level = pinned ? .floating : .normal
        persistPreferences()
        syncMenuStates()
        sendToWeb(["type": "setConfig", "pinned": pinned])
    }

    @objc private func setThemeSystem() {
        themePref = "system"
        persistPreferences()
        syncMenuStates()
        sendToWeb(["type": "setConfig", "themePref": "system"])
    }

    @objc private func setThemeLight() {
        themePref = "light"
        persistPreferences()
        syncMenuStates()
        sendToWeb(["type": "setConfig", "themePref": "light"])
    }

    @objc private func setThemeDark() {
        themePref = "dark"
        persistPreferences()
        syncMenuStates()
        sendToWeb(["type": "setConfig", "themePref": "dark"])
    }

    @objc private func refreshFromMenu() {
        fetchAndPushSnapshot(force: true)
    }

    @objc private func quitApp() {
        persistWindowAnchor(panel.frame)
        persistPreferences()
        NSApp.terminate(nil)
    }
}

// MARK: - Entry Point with Single-Instance Guard

#if BCC_BRIDGE_TEST
runBridgeChecks()
#elseif BCC_WINDOW_TEST
runWindowChecks()
#else
let launchOpts = parseLaunchOptions()
let existingApps = NSRunningApplication.runningApplications(withBundleIdentifier: kAppBundleId)
    .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }

if !existingApps.isEmpty {
    var userInfo: [String: String] = [:]
    if let m = launchOpts.modeOverride { userInfo["mode"] = m }
    if let t = launchOpts.themeOverride { userInfo["theme"] = t }
    DistributedNotificationCenter.default().postNotificationName(
        kControlNotification,
        object: nil,
        userInfo: userInfo,
        deliverImmediately: true
    )
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate(options: launchOpts)
app.delegate = delegate
app.run()
#endif
