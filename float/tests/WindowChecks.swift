import AppKit
import WebKit

private func checkPresentation() {
    func screen(_ width: CGFloat, _ height: CGFloat, dock: CGFloat = 0) -> (NSRect, NSRect) {
        (NSRect(x: 0, y: 0, width: width, height: height), NSRect(x: dock, y: 0, width: width - dock, height: height - 33))
    }
    func resolve(_ preference: DockLayoutPreference, _ width: CGFloat, dock: CGFloat = 0, full: Bool = false) -> DockPresentation {
        let (frame, visible) = screen(width, 956, dock: dock)
        return resolveDockPresentation(preference, screen: frame, visible: visible, fullScreen: full)
    }
    // MacBook Air 13" (1440, 1470) and MacBook Pro 14" (1512) are compact.
    for width: CGFloat in [1280, 1440, 1470, 1512] { precondition(resolve(.auto, width) == .drawer) }
    for width: CGFloat in [1513, 1728, 1920, 2560] { precondition(resolve(.auto, width) == .wing) }
    precondition(resolve(.auto, 1600, dock: 800) == .drawer)
    precondition(resolve(.wing, 1440) == .wing && resolve(.drawer, 2560) == .drawer)
    for choice in DockLayoutPreference.allCases { precondition(resolve(choice, 2560, full: true) == .drawer) }
    precondition(DockLayoutPreference.allCases.map(\.title) ==
        ["自动（大屏连体 / 小屏抽屉）", "始终连体左翼", "始终左缘抽屉"])

    let (frame, visible) = screen(1440, 900)
    func evidence(_ rect: NSRect, _ usable: NSRect? = nil, notch: CGFloat = 0) -> FullScreenEvidence {
        fullScreenEvidence(rect, screen: frame, visible: usable ?? visible, notch: notch)
    }
    precondition(evidence(frame) == .yes && evidence(visible) == .no)
    precondition(evidence(visible, notch: 33) == .ambiguous)
    precondition(evidence(frame.offsetBy(dx: 12, dy: 0)) == .no)

    let drawer = computeDrawerFrames(screen: frame, visible: visible, fullScreen: false, width: 340)
    precondition(drawer.open == NSRect(x: 0, y: 0, width: 280, height: 867))
    precondition(drawer.strip.width == 8 && drawer.strip.minX == 0 && visible.contains(drawer.strip))
    precondition(drawer.strip.height == 420 && abs(drawer.strip.midY - visible.midY) <= 1)
    let withDock = NSRect(x: 70, y: 0, width: 1370, height: 867)
    precondition(computeDrawerFrames(screen: frame, visible: withDock, fullScreen: false, width: 220).open ==
        NSRect(x: 70, y: 0, width: 260, height: 867))
    precondition(computeDrawerFrames(screen: frame, visible: withDock, fullScreen: true, width: 270).open.minX == 0)

    // Same top and height and a zero seam, also where Orca reaches behind the
    // Dock, above the visible area or past the left edge of the screen.
    for orca in [NSRect(x: 400, y: -30, width: 900, height: 880), NSRect(x: 272, y: 120, width: 900, height: 747),
                 NSRect(x: 700.5, y: 40.5, width: 640, height: 500)] {
        let wing = computeSideBySideLayout(orcaRect: orca, dockWidth: 272, visibleRect: visible, canShift: false)
        precondition(!wing.needsSpaceOnLeft && wing.wingFrame.maxX == orca.minX)
        precondition(wing.wingFrame.minY == orca.minY && wing.wingFrame.height == orca.height)
    }
    let moving = attachedWingFrame(orcaRect: NSRect(x: 90, y: 50, width: 900, height: 700), width: 272)
    precondition(moving == NSRect(x: -182, y: 50, width: 272, height: 700))

    // A trace of Stage Manager as recorded: away, gone, and back again.
    var motion = HostMotion()
    let home = NSRect(x: 1359, y: 920, width: 1641, height: 970)
    precondition(motion.dock(home, foreground: true, userDriven: false, now: 0) == home)
    precondition(motion.dock(home, foreground: false, userDriven: false, now: 1) == home)
    for (i, scale) in [0.8, 0.6, 0.25, 0.25].enumerated() {
        let shrunk = NSRect(x: 1300, y: 1000, width: 1641 * scale, height: 970 * scale)
        precondition(motion.dock(shrunk, foreground: false, userDriven: false, now: 2 + Double(i)) == nil)
    }
    motion.hostHidden()
    precondition(motion.dock(NSRect(x: 1410, y: 973, width: 886, height: 675), foreground: true, userDriven: false, now: 7) == nil)
    precondition(motion.dock(NSRect(x: 1361, y: 918, width: 1588, height: 961), foreground: true, userDriven: false, now: 7.1) == home)
    precondition(motion.dock(home, foreground: true, userDriven: false, now: 7.2) == home && !motion.animating)
    // Zoomed by the title bar: join again as soon as the new frame holds still.
    let zoomed = NSRect(x: 1080, y: 919, width: 1920, height: 1001)
    precondition(motion.dock(zoomed, foreground: true, userDriven: false, now: 8) == nil)
    precondition(motion.dock(zoomed, foreground: true, userDriven: false, now: 8.05) == nil)
    precondition(motion.dock(zoomed, foreground: true, userDriven: false, now: 8.1) == zoomed)
    // A drag or resize by hand is followed on every frame.
    let resized = zoomed.insetBy(dx: 40, dy: 30)
    precondition(motion.dock(resized, foreground: true, userDriven: true, now: 9) == resized && !motion.animating)

    let digest = String(repeating: "a", count: 64), old = Date(timeIntervalSince1970: 10), new = Date(timeIntervalSince1970: 20)
    precondition(!isOutdatedInstance(digest: digest, launched: new, installed: old, expected: digest))
    precondition(isOutdatedInstance(digest: digest, launched: old, installed: new, expected: digest))
    precondition(isOutdatedInstance(digest: nil, launched: new, installed: old, expected: digest))
    precondition(!isOutdatedInstance(digest: nil, launched: nil, installed: nil, expected: nil))
}

private func checkDockGeometry() {
    checkPresentation()
    let visible = NSRect(x: 1080, y: 916, width: 1920, height: 974)
    let bounds = CGRect(x: 1080, y: 30, width: 1940, height: 974)
    let orca = cgRectToCocoaRect(bounds, primaryScreenHeight: 1920)
    precondition(orca == NSRect(x: 1080, y: 916, width: 1940, height: 974))
    precondition(cgRectToCocoaRect(CGRect(x: -1440, y: -120, width: 900, height: 700),
                                   primaryScreenHeight: 1920) == NSRect(x: -1440, y: 1340, width: 900, height: 700))
    func dock(_ width: CGFloat, _ top: CGFloat = 148, _ rect: NSRect? = nil) -> NSRect {
        computeDockLeftFrame(orcaRect: rect ?? orca, dockWidth: width, topInset: top,
                             bottomInset: 30, visibleRect: visible)
    }
    precondition(dock(256) == NSRect(x: 1081, y: 946, width: 256, height: 796))
    precondition(dock(256, 38) == NSRect(x: 1081, y: 946, width: 256, height: 906))
    precondition(dock(-30).width == 220 && dock(1000).width == 360)
    let short = NSRect(x: 1230, y: 985, width: 480, height: 317)
    precondition(dock(360, 148, short) == NSRect(x: 1231, y: 1015, width: 216, height: 240))
    let tiny = NSRect(x: 1300, y: 971, width: 390, height: 240)
    precondition(dock(220, 148, tiny).maxY == tiny.maxY)
    precondition(visible.contains(dock(360, 148, orca.offsetBy(dx: -90, dy: -500))))
    precondition(computePeekPillFrame(orcaRect: orca, visibleRect: visible) ==
        NSRect(x: 1090, y: 954, width: 116, height: 32))
    precondition(visible.contains(computePeekPillFrame(orcaRect: orca.offsetBy(dx: -30, dy: -100), visibleRect: visible)))
    precondition(!framesDiffer(orca, orca.offsetBy(dx: 1, dy: -1)))
    precondition(framesDiffer(orca, orca.offsetBy(dx: 1.1, dy: 0)))

    for edge in [HorizontalEdge.left, .right] {
        let frame = NSRect(x: edge == .left ? 1081 : 2700, y: 1100, width: 272, height: 560)
        precondition(resolveHorizontalAnchorEdge(frame: frame, visible: visible) == edge)
        let mini = computeAnchoredFrame(current: frame, size: NSSize(width: 60, height: 504),
                                        visible: visible, edge: edge, snapToEdge: true)
        precondition(mini.minX == (edge == .left ? 1086 : 2934))
        let full = computeAnchoredFrame(current: mini, size: frame.size, visible: visible, edge: edge, snapToEdge: false)
        precondition(full.maxY == frame.maxY && full.size == frame.size)
        precondition(edge == .left ? full.minX == mini.minX : full.maxX == mini.maxX)
    }
    precondition(expandedMode(savedMode: "dock-left", lastExpandedMode: nil) == "dock-left")
    precondition(expandedMode(savedMode: "mini", lastExpandedMode: "dock-left") == "dock-left")
    precondition(expandedMode(savedMode: "mini", lastExpandedMode: "invalid") == "float")
    precondition(expandedMode(savedMode: nil, lastExpandedMode: nil) == "dock-left")
    precondition(!shouldOpenTrayMenu(eventType: .leftMouseUp, modifiers: []))
    precondition(!shouldOpenTrayMenu(eventType: .leftMouseUp, modifiers: [.shift]))
    precondition(shouldOpenTrayMenu(eventType: .leftMouseUp, modifiers: [.option]))
    precondition(shouldOpenTrayMenu(eventType: .leftMouseUp, modifiers: [.control]))
    precondition(shouldOpenTrayMenu(eventType: .rightMouseUp, modifiers: []))
    let stack = [30, 10, 20].map { [kCGWindowNumber as String: $0] as [String: Any] }
    precondition(isWindow(20, below: 10, in: stack) && !isWindow(30, below: 10, in: stack))
    precondition(!isWindow(99, below: 10, in: stack) && !isWindow(20, below: 99, in: stack), "an unseen window proves nothing")
    func info(_ n: Int, _ r: CGRect, _ pid: Int = 12, _ layer: Int = 0, _ visible: Bool = true) -> [String: Any] {
        ["kCGWindowOwnerPID": NSNumber(value: pid), "kCGWindowLayer": layer, "kCGWindowNumber": n,
         "kCGWindowIsOnscreen": visible, "kCGWindowBounds": r.dictionaryRepresentation]
    }
    let ignored = [info(1, bounds, 13), info(2, bounds, 12, 3), info(3, bounds, 12, 0, false),
                   info(4, CGRect(x: 0, y: 0, width: 1900, height: 45))]
    precondition(largestOrcaWindow(in: ignored, pid: 12, primaryScreenHeight: 1920) == nil)
    let windows = ignored + [info(5, bounds), info(6, short)]
    precondition(largestOrcaWindow(in: windows, pid: 12, primaryScreenHeight: 1920) ==
                 OrcaWindow(windowNumber: 5, cocoaRect: orca, pid: 12))
    precondition(cocoaRectToCGRect(orca, primaryScreenHeight: 1920) == bounds)
    let ready = computeSideBySideLayout(orcaRect: visible.offsetBy(dx: 320, dy: 0), dockWidth: 256,
                                        visibleRect: visible, canShift: false)
    precondition(!ready.needsSpaceOnLeft && ready.targetOrcaFrame == nil)
    precondition(ready.wingFrame == NSRect(x: 1144, y: 916, width: 256, height: 974))
    for gap: CGFloat in [254, 255, 256, 330] {
        let main = visible.offsetBy(dx: gap, dy: 0)
        let wing = computeSideBySideLayout(orcaRect: main, dockWidth: 256, visibleRect: visible, canShift: true)
        precondition(wing.wingFrame.maxX == main.minX && !wing.wingFrame.intersects(main))
        precondition(visible.contains(wing.wingFrame) && wing.targetOrcaFrame == nil)
    }
    let fallback = computeSideBySideLayout(orcaRect: orca, dockWidth: 272, visibleRect: visible, canShift: false)
    precondition(fallback.needsSpaceOnLeft && fallback.targetOrcaFrame == nil && fallback.wingFrame == dock(272))
    let shifted = computeSideBySideLayout(orcaRect: orca, dockWidth: 272, visibleRect: visible, canShift: true)
    precondition(shifted.wingFrame == NSRect(x: 1080, y: 916, width: 272, height: 974))
    let right = shifted.targetOrcaFrame!
    precondition(right == NSRect(x: 1352, y: 916, width: 1648, height: 974))
    precondition(shifted.wingFrame.maxX == right.minX && !right.intersects(shifted.wingFrame))
    let oversized = WingFrame(bounds)
    let usable = cocoaRectToCGRect(visible, primaryScreenHeight: 1920)
    let clipped = WingFrame(cocoaRectToCGRect(right, primaryScreenHeight: 1920))
    let op = WingRequest(action: .shift, windowNumber: 63, expected: oversized, target: clipped, divider: false)
    precondition(op.fits(number: 63, current: bounds, visible: usable))
    precondition(!op.fits(number: 64, current: bounds, visible: usable))
    precondition(!op.fits(number: 63, current: bounds.offsetBy(dx: 8, dy: 0), visible: usable))
    precondition(!op.fits(number: 63, current: bounds, visible: usable.insetBy(dx: 5, dy: 0)))
    let invalid = WingRequest(action: .shift, windowNumber: 63, expected: oversized,
        target: WingFrame(clipped.rect.offsetBy(dx: 0, dy: 8)), divider: false)
    precondition(!invalid.fits(number: 63, current: bounds, visible: usable))
    let smaller = computeSideBySideLayout(orcaRect: right, dockWidth: 230, visibleRect: visible,
                                          canShift: true, resizingFrom: visible.minX)
    precondition(smaller.targetOrcaFrame?.minX == 1310 && smaller.targetOrcaFrame?.maxX == 3000)
    var narrow = visible
    narrow.size.width = 600
    precondition(computeSideBySideLayout(orcaRect: narrow, dockWidth: 220, visibleRect: visible,
                                         canShift: true).targetOrcaFrame?.width == 640)
    precondition(computeSideBySideLayout(orcaRect: narrow, dockWidth: 220, visibleRect: narrow,
                                         canShift: true).targetOrcaFrame == nil)
    precondition(maximumWingWidth(narrow) == 228 && maximumWingWidth(visible) == 360)
    let record = OrcaShiftRecord(orcaPid: 7, windowNumber: 42, screenNumber: 3,
                                  originalCGX: 1080, originalCGWidth: 1920, dockedSeamCGX: 1352)
    let frame = CGRect(x: 1352, y: 64, width: 1648, height: 740)
    func restored(_ dx: CGFloat, pid: pid_t = 7, n: Int = 42, screen: UInt32 = 3) -> CGRect? {
        record.restoredFrame(current: frame.offsetBy(dx: dx, dy: 0), pid: pid, number: n, screen: screen)
    }
    precondition(restored(0) == CGRect(x: 1080, y: 64, width: 1920, height: 740))
    precondition(restored(28)?.width == 1948 && restored(-28)?.width == 1920)
    precondition(restored(28.1) == nil && restored(-29) == nil)
    precondition(restored(0, pid: 8) == nil && restored(0, n: 41) == nil && restored(0, screen: 2) == nil)
}

// Simulate only Orca's AX boundary. The NSPanel, WebKit page, callbacks, local
// defaults, timers and switching logic all run in the real application code.
private final class WingFixture {
    let screen: NSScreen
    let original: NSRect
    var current: NSRect
    var trusted = false
    var hostTrusted = false
    var reportedPid: pid_t = 41
    var hostWrites: [OrcaAXWindow.Adjustment] = []
    var fullScreen = false
    var mouseDown = false
    var sidebar = NativeSidebarState.expanded
    var commands: [OrcaAction] = []
    var writes: [String] = []
    var pendingAnimation = false
    let asynchronous: Bool
    let prefs: UserDefaults
    let primaryHeight = NSScreen.screens.first!.frame.height
    var host: OrcaWindow { OrcaWindow(windowNumber: 63, cocoaRect: current, pid: 41) }
    var frame: CGRect {
        get { cocoaRectToCGRect(current, primaryScreenHeight: primaryHeight) }
        set { current = cgRectToCocoaRect(newValue, primaryScreenHeight: primaryHeight) }
    }

    init(_ prefs: UserDefaults, scenario: String) {
        self.prefs = prefs
        asynchronous = ["wingauto", "wingquit", "wingresize", "wingbridge", "wingpriority", "wingwide"].contains(scenario)
        let screen = NSScreen.screens.first(where: { $0.visibleFrame.width >= 900 })!
        self.screen = screen
        let v = screen.visibleFrame
        original = NSRect(x: v.minX, y: v.minY + 32, width: v.width, height: min(700, v.height - 70))
        current = original
        trusted = ["wingrestart", "wingguard", "wingquit", "wingresize", "wingpriority", "wingwide"].contains(scenario)
        if scenario == "wingwide" { current.size.width += 20 }
        hostTrusted = ["wingbridge", "wingpriority"].contains(scenario)
        if scenario == "wingbridge" { reportedPid = 76558 }
        if scenario == "wingguard" { fullScreen = true; sidebar = .unknown }
        if scenario == "wingrestart" {
            let display = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as! NSNumber).uint32Value
            let record = OrcaShiftRecord(orcaPid: 41, windowNumber: 63, screenNumber: display,
                originalCGX: v.minX, originalCGWidth: v.width, dockedSeamCGX: v.minX + 256)
            prefs.set(try! JSONEncoder().encode(record), forKey: "orcaShiftRecord")
            prefs.set("dock-left", forKey: "mode")
            sidebar = .collapsed
            makeRoom()
        }
    }

    func makeRoom() {
        current.origin.x = original.minX + 256
        current.size.width = original.width - 256
    }

    // As on Electron, setting an attribute acknowledges the command immediately,
    // but consecutive writes before the window reaches its new frame would race.
    func animate(_ rect: CGRect) {
        precondition(!pendingAnimation)
        if !asynchronous || frame == rect { frame = rect; return }
        pendingAnimation = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
            self.frame = rect
            self.pendingAnimation = false
        }
    }

    var access: OrcaAccessibility {
        OrcaAccessibility(trusted: { self.trusted }, mouseDown: { self.mouseDown }, window: { pid, cg in
            precondition(self.trusted && pid == 41 && cg == self.frame)
            return self.ax
        })
    }

    var ax: OrcaAXWindow {
            OrcaAXWindow(isFullScreen: self.fullScreen, readSidebar: { self.sidebar }, setSize: { size in
                precondition(!self.fullScreen && self.prefs.data(forKey: "orcaShiftRecord") != nil)
                self.writes.append("size")
                self.animate(CGRect(origin: self.frame.origin, size: size))
                return true
            }, setPosition: { origin in
                precondition(!self.fullScreen && self.prefs.data(forKey: "orcaShiftRecord") != nil)
                self.writes.append("position")
                self.animate(CGRect(origin: origin, size: self.frame.size))
                return true
            })
    }

    var transport: WingTransport? {
        guard hostTrusted else { return nil }
        func reply() -> WingReply {
            WingReply(ok: true, hostOrcaPid: reportedPid, bridgeAxTrusted: hostTrusted,
                      windowNumber: host.windowNumber, frame: WingFrame(frame), fullScreen: fullScreen, sidebar: sidebar)
        }
        return WingTransport(check: { $0(reply()) }, read: { $0(reply()) }, write: { op, done in
            precondition(self.hostTrusted && !self.trusted && self.reportedPid == self.host.pid)
            precondition(op.fits(number: self.host.windowNumber, current: self.frame,
                visible: cocoaRectToCGRect(self.screen.visibleFrame, primaryScreenHeight: self.primaryHeight)))
            self.hostWrites.append(op.action)
            self.ax.adjust(op.action, to: op.target.rect, read: { self.frame }, canWrite: { !self.mouseDown }) { ok in
                precondition(ok)
                DispatchQueue.main.async { done(reply()) }
            }
        })
    }

    func command(_ action: OrcaAction, completion: @escaping (OrcaCommandResult) -> Void) {
        commands.append(action)
        if action == .sidebar { sidebar = sidebar == .expanded ? .collapsed : .expanded }
        completion(action == .tasks ? .failure("请先退出 Orca 设置页面") : .success)
    }
}

// Real, fully transparent windows of this process stand in for Orca and for
// another app, so the order is what WindowServer reports. Nothing is visible.
private final class ZOrderFixture {
    let orca: NSWindow
    let other: NSWindow
    var hidden = false
    var host: OrcaWindow? {
        hidden ? nil : OrcaWindow(windowNumber: orca.windowNumber, cocoaRect: orca.frame,
                                  pid: ProcessInfo.processInfo.processIdentifier)
    }

    init() {
        let visible = NSScreen.screens.first!.visibleFrame
        func make(_ rect: NSRect) -> NSWindow {
            let window = NSWindow(contentRect: rect, styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            return window
        }
        orca = make(NSRect(x: visible.minX + 300, y: visible.minY + 60, width: 700, height: 600))
        other = make(NSRect(x: visible.minX + 100, y: visible.minY + 20, width: 800, height: 500))
        orca.orderFrontRegardless()
    }

    func stack(_ panel: NSWindow) -> [String] {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
        let pid = Int(ProcessInfo.processInfo.processIdentifier)
        return list.compactMap { row in
            guard row[kCGWindowOwnerPID as String] as? Int == pid, let n = row[kCGWindowNumber as String] as? Int else { return nil }
            if n == panel.windowNumber { return "wing" }
            if n == orca.windowNumber { return "orca" }
            if n == other.windowNumber { return "other" }
            return NSApp.windows.first { $0.windowNumber == n }?.title == "Bot 指挥台接缝衬底" ? "seam" : nil
        }
    }

    func close() { orca.close(); other.close() }
}

// Exercise the real panel, WKScriptMessageHandler and termination path in a
// separate, invisible process. Never subscribe to the user's Orca or defaults.
func runWindowChecks() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let scenario = CommandLine.arguments[1]
    let domain = "bcc.window.test.\(UUID().uuidString)"
    let prefs = UserDefaults(suiteName: domain)!
    let isFullHeightScenario = scenario == "fullheight"
    let wing = scenario.hasPrefix("wing")
    let testDockWidth: CGFloat = scenario == "wingmanual" ? 220 : 256
    if wing { prefs.set(Double(testDockWidth), forKey: "dockWidth") }
    let startsExpanded = wing || ["float", "fullheight", "dock", "dockrestore", "anchors", "drawer", "zorder"].contains(scenario)
    if scenario == "dockrestore" {
        prefs.set("dock-left", forKey: "lastExpandedMode")
        prefs.set(101, forKey: "dockWidth")
        prefs.set("keepTrafficOnly", forKey: "dockTopMode")
        prefs.set(false, forKey: "globalHotkeyEnabled")
    }
    let initialSavedHeight: Double = isFullHeightScenario ? 1180 : 440
    prefs.set(isFullHeightScenario ? "float" : "mini", forKey: "mode")
    prefs.set(false, forKey: "pinned")
    prefs.set("light", forKey: "themePref")
    // The first display can be a compact one. Only the drawer checks may depend on that.
    prefs.set(scenario == "drawer" ? "drawer" : "wing", forKey: "dockLayout")
    prefs.set(272, forKey: "floatWidth")
    prefs.set(initialSavedHeight, forKey: "floatHeight")
    let bridge = BridgeClient(discoveryURL: URL(fileURLWithPath: CommandLine.arguments[2]))
    let options = LaunchOptions(modeOverride: startsExpanded ? "float" : nil)
    let visible = NSScreen.screens.first!.visibleFrame
    let orcaRect = NSRect(x: visible.minX + 38, y: visible.minY + 50, width: 740, height: min(700, visible.height - 76))
    var fixture: OrcaWindow? = OrcaWindow(windowNumber: 10, cocoaRect: orcaRect)
    let sim = wing || scenario == "drawer" ? WingFixture(prefs, scenario: scenario) : nil
    let zorder = scenario == "zorder" ? ZOrderFixture() : nil
    let controller = AppDelegate(options: options, defaults: prefs, bridge: bridge,
        windowProvider: { if let zorder { return zorder.host }; return sim?.host ?? fixture }, accessibility: sim?.access, commandHandler: sim?.command,
        wingTransport: sim?.transport)
    let panel = controller.prepareFloatingPanel()
    let fixedStyle = panel.styleMask
    precondition(fixedStyle.contains(.resizable) && fixedStyle.contains(.nonactivatingPanel))
    panel.alphaValue = 0
    let web = panel.contentView!.subviews.first as! WKWebView
    let expectedMode = scenario == "mini" ? "mini" : "float"
    var expectedFinalHeight = initialSavedHeight
    var closing = false
    _ = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification,
                                                object: app, queue: .main) { _ in
        let prefs = UserDefaults(suiteName: domain)!
        defer { prefs.removePersistentDomain(forName: domain) }
        precondition(closing)
        if scenario == "wingquit", let sim {
            precondition(sim.current == sim.original && sim.sidebar == .expanded)
            precondition(sim.writes == ["size", "position", "size", "position", "size"])
            precondition(sim.commands == [.sidebar, .sidebar])
            precondition(prefs.data(forKey: "orcaShiftRecord") == nil)
            precondition(prefs.string(forKey: "mode") == "dock-left")
            print("closed \(scenario)")
            return
        }
        precondition(prefs.string(forKey: "mode") == expectedMode)
        precondition(prefs.object(forKey: "pinned") as? Bool == false)
        precondition(prefs.string(forKey: "themePref") == "light")
        precondition(prefs.string(forKey: "lastExpandedMode") == "float")
        precondition(prefs.bool(forKey: "globalHotkeyEnabled") == (scenario != "dockrestore"))
        precondition(prefs.double(forKey: "anchorRightX") == panel.frame.maxX)
        precondition(prefs.double(forKey: "anchorTopY") == panel.frame.maxY)
        precondition(prefs.double(forKey: "floatWidth") == 272)
        precondition(abs(prefs.double(forKey: "floatHeight") - expectedFinalHeight) <= 1.0)
        print("closed \(scenario)")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
        prefs.removePersistentDomain(forName: domain)
        print("Window check timed out: \(scenario)")
        exit(3)
    }
    Task { @MainActor in
        func waitFor(_ predicate: String) async throws {
            for _ in 0..<120 {
                if try await web.evaluateJavaScript("Boolean(\(predicate))") as? Bool == true { return }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            let layout = try await web.evaluateJavaScript("""
                JSON.stringify({width: innerWidth, height: innerHeight, header:
                    [...document.querySelectorAll('.grip-title, .grip button')].map(b =>
                      [b.dataset.action || 'title', b.clientWidth, b.scrollWidth, b.getBoundingClientRect().right])})
                """)
            throw NSError(domain: "WindowChecks", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(predicate)\n\(String(describing: layout))"])
        }
        func click(_ action: String) async throws {
            _ = try await web.evaluateJavaScript("document.querySelector('[data-action=\(action)]').click(); true")
        }
        func checkSharedDOM() async throws {
            let script = try String(contentsOfFile: "tests/MultiGroupChecks.js", encoding: .utf8)
            let result = try await web.evaluateJavaScript(script)
            guard result as? String == "ok" else {
                print("Shared Bot DOM check failed: \(String(describing: result))")
                exit(2)
            }
        }
        do {
            if let zorder {
                try await waitFor("document.querySelector('[data-action=mode-dock-left]')")
                app.setActivationPolicy(.accessory)
                panel.orderFrontRegardless()
                try await click("mode-dock-left")
                try await waitFor("document.querySelector('.docked-left.wing')")
                precondition(panel.frame.maxX == zorder.orca.frame.minX && panel.level == .normal)
                precondition(panel.frame.minY == zorder.orca.frame.minY && panel.frame.height == zorder.orca.frame.height)
                // Another app in front: the shell is one block below it.
                zorder.other.orderFrontRegardless()
                try await Task.sleep(nanoseconds: 60_000_000)
                controller.orderWing(zorder.host!, foreground: false)
                CATransaction.flush()
                precondition(zorder.stack(panel) == ["other", "wing", "orca", "seam"], "\(zorder.stack(panel))")
                // Orca comes back. Measure the actual reordering, not the event delivery.
                zorder.orca.orderFrontRegardless()
                let start = ProcessInfo.processInfo.systemUptime
                controller.orderWing(zorder.host!, foreground: true)
                CATransaction.flush()
                let requested = ProcessInfo.processInfo.systemUptime - start
                while zorder.stack(panel) != ["wing", "orca", "seam", "other"],
                      ProcessInfo.processInfo.systemUptime - start < 0.2 {}
                let elapsed = ProcessInfo.processInfo.systemUptime - start
                precondition(zorder.stack(panel) == ["wing", "orca", "seam", "other"], "\(zorder.stack(panel))")
                // WindowServer applies an order on the next display refresh.
                precondition(requested < 0.016, "reordering took \(requested * 1000)ms")
                precondition(elapsed < 0.05, "reordering became visible after \(elapsed * 1000)ms")
                if let log = ProcessInfo.processInfo.environment["BCC_ZORDER_LOG"] {
                    try "requested \(requested * 1000)ms, visible \(elapsed * 1000)ms".write(toFile: log, atomically: true, encoding: .utf8)
                }
                // Hidden and shown again as a unit.
                zorder.hidden = true
                for _ in 0..<60 where panel.isVisible { try await Task.sleep(nanoseconds: 20_000_000) }
                precondition(!panel.isVisible)
                for _ in 0..<50 where zorder.stack(panel).count > 2 { try await Task.sleep(nanoseconds: 20_000_000) }
                precondition(zorder.stack(panel) == ["orca", "other"], "\(zorder.stack(panel))")
                zorder.hidden = false
                for _ in 0..<60 where !panel.isVisible { try await Task.sleep(nanoseconds: 20_000_000) }
                precondition(panel.isVisible && panel.frame.maxX == zorder.orca.frame.minX)
                try await click("mode-float")
                try await waitFor("document.querySelector('.floater:not(.docked-left)')")
                for _ in 0..<50 where zorder.stack(panel).contains("seam") { try await Task.sleep(nanoseconds: 20_000_000) }
                precondition(!zorder.stack(panel).contains("seam"))
                zorder.close()
            }
            if scenario == "drawer", let sim {
                func settle(_ condition: () -> Bool) async throws {
                    for _ in 0..<120 {
                        if condition() { return }
                        try await Task.sleep(nanoseconds: 20_000_000)
                    }
                    throw NSError(domain: "Drawer", code: 4, userInfo: [NSLocalizedDescriptionKey:
                        "Drawer did not settle \(panel.frame) \(panel.hasShadow)"])
                }
                var pointer = NSPoint(x: sim.screen.frame.midX, y: sim.screen.frame.midY)
                controller.pointer = { pointer }
                sim.trusted = true
                let frames = computeDrawerFrames(screen: sim.screen.frame, visible: sim.screen.visibleFrame,
                                                 fullScreen: false, width: 256)
                let inside = NSPoint(x: frames.strip.midX, y: frames.strip.midY)
                try await waitFor("document.querySelector('[data-action=mode-dock-left]')")
                try await click("mode-dock-left")
                try await settle { panel.frame == frames.strip }
                precondition(web.isHidden && panel.styleMask == fixedStyle)
                // Orca keeps its full width and nothing toggles its sidebar.
                precondition(sim.current == sim.original && sim.writes.isEmpty && sim.commands.isEmpty)
                // Brushing past is ignored, resting opens.
                pointer = inside
                controller.drawerPointerEntered()
                pointer = NSPoint(x: inside.x + 300, y: inside.y)
                try await Task.sleep(nanoseconds: 220_000_000)
                precondition(panel.frame == frames.strip)
                pointer = inside
                controller.drawerPointerEntered()
                try await settle { panel.frame == frames.open && panel.hasShadow }
                precondition(!web.isHidden && web.frame.width == frames.open.width && (260...280).contains(panel.frame.width))
                try await waitFor("document.querySelector('.docked-left.drawer') && innerWidth === \(Int(frames.open.width))")
                // It stays while the pointer is inside, and closes after it left.
                try await Task.sleep(nanoseconds: 600_000_000)
                precondition(panel.frame == frames.open)
                pointer = NSPoint(x: frames.open.maxX + 200, y: inside.y)
                try await settle { panel.frame == frames.strip }
                // Pinned, it survives the pointer leaving.
                pointer = inside
                controller.drawerPointerEntered()
                try await settle { panel.frame == frames.open && panel.hasShadow }
                _ = try await web.evaluateJavaScript("window.webkit.messageHandlers.bcc.postMessage({type:'setDrawerPinned',pinned:true}); true")
                try await settle { prefs.bool(forKey: "drawerPinned") }
                pointer = NSPoint(x: frames.open.maxX + 200, y: inside.y)
                try await Task.sleep(nanoseconds: 700_000_000)
                precondition(panel.frame == frames.open && sim.writes.isEmpty)
                _ = try await web.evaluateJavaScript("window.webkit.messageHandlers.bcc.postMessage({type:'setDrawerPinned',pinned:false}); true")
                try await settle { panel.frame == frames.strip }
                // The override applies at once: from drawer to one shell with Orca.
                controller.setLayout(.wing)
                try await waitFor("document.querySelector('.docked-left.wing:not(.drawer)')")
                try await settle { panel.frame.maxX == sim.current.minX && sim.current.minX == sim.original.minX + 256 }
                precondition(panel.frame.height == sim.current.height && !panel.hasShadow && !web.isHidden)
                let shifted = sim.current, writes = sim.writes.count
                // Full screen turns the wing into a drawer without touching Orca, and back.
                sim.current = sim.screen.frame
                sim.fullScreen = true
                try await settle { panel.frame.width == kDrawerStripWidth }
                precondition(panel.frame.minX == sim.screen.frame.minX && sim.writes.count == writes)
                precondition(panel.frame.maxY <= sim.screen.visibleFrame.maxY)
                sim.current = shifted
                sim.fullScreen = false
                try await settle { panel.frame.maxX == shifted.minX && panel.frame.height == shifted.height }
                try await click("mode-float")
                try await waitFor("document.querySelector('.floater:not(.docked-left)')")
                try await settle { sim.current == sim.original }
                precondition(panel.hasShadow && panel.contentView?.layer?.cornerRadius == 14)
                precondition(panel.contentView?.layer?.maskedCorners == [.layerMinXMinYCorner, .layerMinXMaxYCorner,
                    .layerMaxXMinYCorner, .layerMaxXMaxYCorner])
                precondition(web.frame == panel.contentView!.bounds)
            } else if let sim {
                func until(_ condition: () -> Bool) async throws {
                    for _ in 0..<140 {
                        if condition() { return }
                        try await Task.sleep(nanoseconds: 20_000_000)
                    }
                    throw NSError(domain: "Wing", code: 2, userInfo: [NSLocalizedDescriptionKey:
                        "Wing did not settle \(sim.current), \(panel.frame), \(sim.commands), \(sim.writes)"])
                }
                if scenario == "wingrestart" {
                    try await waitFor("document.querySelector('.docked-left')")
                    _ = controller.applicationShouldHandleReopen(app, hasVisibleWindows: true)
                } else {
                    try await waitFor("document.querySelector('[data-action=mode-dock-left]')")
                    try await click("mode-dock-left")
                }
                if !sim.trusted {
                    try await waitFor("""
                        document.querySelector('.wing-guide')?.textContent.includes('开启自动让位') &&
                        document.querySelector('[data-action=enable-wing]') && !document.querySelector('.wing')
                        """)
                    let fallback = computeDockLeftFrame(orcaRect: sim.original, dockWidth: testDockWidth, topInset: 148,
                        bottomInset: 30, visibleRect: sim.screen.visibleFrame)
                    precondition(panel.frame == fallback && sim.commands.isEmpty && sim.writes.isEmpty)
                    if scenario == "wingmanual" {
                        try await click("native-sidebar")
                        try await waitFor("document.querySelector('.peek-pill')")
                        sim.makeRoom()
                    } else {
                        sim.mouseDown = true
                        if scenario == "wingbridge" { sim.reportedPid = sim.host.pid }
                        else { sim.trusted = true }
                        try await waitFor("!document.querySelector('[data-action=enable-wing]')")
                        precondition(sim.writes.isEmpty && sim.commands.isEmpty && sim.current == sim.original)
                        sim.mouseDown = false
                    }
                }
                if scenario == "wingguard" {
                    try await waitFor("document.querySelector('[data-action=retry-wing]') && !document.querySelector('[data-action=enable-wing]')")
                    precondition(sim.writes.isEmpty && sim.commands.isEmpty)
                    sim.fullScreen = false
                    try await click("retry-wing")
                }
                try await waitFor("""
                    document.querySelector('.docked-left.wing') && !document.querySelector('.wing-guide, .peek-pill') &&
                    document.querySelector('.panefoot').clientHeight + 1 === 30 &&
                    document.querySelector('[data-action=native-sidebar]').textContent.trim() === '原生栏' &&
                    document.querySelector('[data-action=orca-tasks]').textContent.trim() === '项目任务' &&
                    document.querySelector('[data-action=orca-tasks]').getAttribute('aria-label') === '项目任务' &&
                    [...document.querySelectorAll('.wing-tools button')].every(b =>
                      b.scrollWidth <= b.clientWidth && b.getBoundingClientRect().right <= innerWidth)
                    """)
                precondition(panel.frame.maxX == sim.current.minX && !panel.frame.intersects(sim.current))
                precondition(panel.frame.minY == sim.current.minY && panel.frame.maxY == sim.current.maxY)
                precondition(!panel.hasShadow && panel.styleMask == fixedStyle)
                precondition(panel.contentView?.layer?.cornerRadius == kWingCornerRadius)
                precondition(panel.contentView?.layer?.maskedCorners == [.layerMinXMinYCorner, .layerMinXMaxYCorner])
                if scenario == "wingmanual" {
                    precondition(sim.commands.isEmpty && sim.writes.isEmpty)
                    try await click("native-sidebar")
                    try await click("orca-tasks")
                    try await waitFor("""
                        innerWidth === 220 && document.querySelector('#toast.show')?.textContent ===
                          '请先退出 Orca 设置页面' &&
                        document.querySelector('#toast').scrollWidth <= document.querySelector('#toast').clientWidth
                        """)
                    try await click("orca-search")
                    try await until { sim.commands == [.sidebar, .tasks, .search] }
                    precondition(sim.writes.isEmpty)
                    sim.current = sim.original
                    try await waitFor("document.querySelector('.wing-guide [data-action=enable-wing]')")
                } else if scenario == "wingrestart" {
                    precondition(sim.commands.isEmpty && sim.writes.isEmpty)
                } else {
                    try await until { prefs.data(forKey: "wingSidebarSession") != nil }
                    precondition(sim.writes == ["size", "position", "size"])
                    precondition(sim.current.maxX == sim.original.maxX)
                    precondition(prefs.data(forKey: "orcaShiftRecord") != nil)
                    if scenario == "wingguard" {
                        precondition(sim.commands.isEmpty)
                        sim.current.origin.x += 68
                        try await until { panel.frame.maxX == sim.current.minX }
                    } else {
                        precondition(sim.commands == [.sidebar] && sim.sidebar == .collapsed)
                        _ = controller.applicationShouldHandleReopen(app, hasVisibleWindows: true)
                        precondition(sim.commands == [.sidebar] && sim.writes.count == 3)
                        if scenario == "wingpriority" {
                            precondition(sim.hostWrites.isEmpty)
                            sim.trusted = false
                            NotificationCenter.default.post(name: NSApplication.didBecomeActiveNotification, object: app)
                            try await waitFor("document.querySelector('.wing') && !document.querySelector('.wing-guide')")
                        }
                        if scenario == "wingquit" {
                            app.delegate = controller
                            closing = true
                            try await click("close-window")
                            return
                        }
                        if scenario == "wingresize" {
                            // AppKit's real panel and the delegate see delayed AX
                            // acknowledgments. A burst should keep only its last width.
                            let start = Notification(name: NSWindow.willStartLiveResizeNotification, object: panel)
                            let end = Notification(name: NSWindow.didEndLiveResizeNotification, object: panel)
                            let wider = min(292, sim.original.width - 640)
                            for width in [wider, CGFloat(220)] {
                                controller.windowWillStartLiveResize(start)
                                controller.resizeDock(to: width == wider ? wider - 2 : 236)
                                controller.resizeDock(to: width)
                                controller.windowDidEndLiveResize(end)
                                precondition(!panel.frame.intersects(sim.current))
                                try await until {
                                    sim.current.minX == sim.original.minX + width &&
                                    sim.current.maxX == sim.original.maxX && !sim.pendingAnimation &&
                                    panel.frame.maxX == sim.current.minX && panel.frame.width == width
                                }
                                let record = try JSONDecoder().decode(OrcaShiftRecord.self,
                                    from: prefs.data(forKey: "orcaShiftRecord")!)
                                precondition(record.originalCGX == sim.original.minX &&
                                    record.originalCGWidth == sim.original.width && record.dockedSeamCGX == sim.current.minX)
                                precondition(prefs.double(forKey: "dockWidth") == width && sim.commands == [.sidebar])
                            }
                            precondition(sim.writes == Array(repeating: ["size", "position", "size"], count: 5).flatMap { $0 })
                        }
                        try await click("mode-mini")
                        try await waitFor("document.querySelector('.tinybar')")
                        try await until { sim.current == sim.original && prefs.data(forKey: "orcaShiftRecord") == nil }
                        precondition(sim.current == sim.original && prefs.data(forKey: "orcaShiftRecord") == nil)
                        precondition(sim.writes.suffix(5) == ["size", "position", "size", "position", "size"])
                        precondition(sim.writes.count == (scenario == "wingresize" ? 17 : 5))
                        precondition(sim.commands == [.sidebar, .sidebar] && sim.sidebar == .expanded)
                        try await click("expand")
                        try await waitFor("document.querySelector('.wing')")
                        try await until { sim.commands.count == 3 }
                        try await click("native-sidebar")
                        try await until { sim.commands.count == 4 && sim.sidebar == .expanded }
                    }
                }
                try await click("mode-float")
                try await waitFor("document.querySelector('.floater:not(.docked-left)') && !document.querySelector('.wing-tools')")
                try await until { prefs.data(forKey: "orcaShiftRecord") == nil }
                precondition(panel.styleMask == fixedStyle && panel.hasShadow)
                precondition(prefs.data(forKey: "orcaShiftRecord") == nil)
                if scenario == "wingguard" {
                    precondition(sim.current.minX == sim.original.minX + 324 && sim.commands.isEmpty && sim.writes.count == 3)
                } else {
                    precondition(sim.current == sim.original)
                    if scenario == "wingrestart" { precondition(sim.writes == ["position", "size"] && sim.commands.isEmpty) }
                    if scenario == "wingauto" { precondition(sim.commands.count == 4 && sim.writes.count == 10) }
                    if scenario == "wingbridge" { precondition(sim.hostWrites == [.shift, .restore, .shift, .restore]) }
                    if scenario == "wingpriority" { precondition(sim.hostWrites == [.restore, .shift, .restore]) }
                    if scenario == "wingwide" { precondition(sim.writes.count == 10 && sim.current.width == sim.screen.visibleFrame.width) }
                    if scenario == "wingresize" { precondition(sim.commands.count == 4 && sim.writes.count == 22) }
                }
            }
            if scenario == "dock" || scenario == "dockrestore" {
                checkDockGeometry()
                let restoring = scenario == "dockrestore"
                if restoring {
                    try await waitFor("document.querySelector('.docked-left')")
                    _ = controller.applicationShouldHandleReopen(app, hasVisibleWindows: false)
                } else {
                    try await waitFor("document.querySelector('[data-action=mode-dock-left]')")
                    try await click("mode-dock-left")
                }
                let width: CGFloat = restoring ? 220 : 256
                let expected = computeDockLeftFrame(orcaRect: orcaRect, dockWidth: width, topInset: 148,
                                                    bottomInset: 30, visibleRect: visible)
                try await waitFor("""
                    document.querySelector('.docked-left [data-action=native-sidebar]') &&
                    document.querySelector('.wing-guide [data-action=enable-wing]') &&
                    document.querySelector('[data-action=orca-tasks]') &&
                    document.querySelector('[data-action=mode-float]') &&
                    !document.querySelector('[data-action=toggle-pin], [data-resize-toggle-height]') &&
                    innerWidth === \(Int(width)) &&
                    document.querySelector('.grip-title').scrollWidth <= document.querySelector('.grip-title').clientWidth &&
                    [...document.querySelectorAll('.grip button')].every(b => b.getBoundingClientRect().right <= innerWidth)
                    """)
                precondition(panel.frame == expected && panel.styleMask == fixedStyle && !panel.hasShadow)
                precondition(panel.contentView?.layer?.cornerRadius == 0)
                precondition(prefs.string(forKey: "mode") == "dock-left" && prefs.double(forKey: "dockWidth") == width)
                try await checkSharedDOM()
                if !restoring {
                    // Force a temporary cap between the minimum and the default width.
                    // Growing Orca again must restore the preference, not the cap.
                    var narrower = orcaRect
                    narrower.size.width = 249 / 0.45
                    fixture = OrcaWindow(windowNumber: 10, cocoaRect: narrower)
                    try await waitFor("""
                        Math.abs(innerWidth - 249) <= 1 &&
                        document.querySelector('.grip-title').scrollWidth <= document.querySelector('.grip-title').clientWidth &&
                        [...document.querySelectorAll('.grip button')].every(b => b.getBoundingClientRect().right <= innerWidth)
                        """)
                    fixture = OrcaWindow(windowNumber: 10, cocoaRect: orcaRect)
                    try await waitFor("innerWidth === 256")
                    precondition(prefs.double(forKey: "dockWidth") == width && panel.frame == expected)
                }
                try await click("native-sidebar")
                try await waitFor("document.querySelector('.peek-pill')?.textContent.includes('返回指挥台') && innerWidth === 116 && innerHeight === 32")
                precondition(panel.frame == computePeekPillFrame(orcaRect: orcaRect, visibleRect: visible))
                precondition(panel.minSize == panel.maxSize && panel.styleMask == fixedStyle)
                try await click("return-dock")
                try await waitFor("document.querySelector('.docked-left') && innerWidth === \(Int(width))")
                precondition(panel.frame == expected)
                try await click("native-sidebar")
                try await waitFor("document.querySelector('.peek-pill')")
                bridge.onSSEEvent?("control", Data(#"{"action":"expand"}"#.utf8))
                try await waitFor("document.querySelector('.docked-left') && !document.querySelector('.peek-pill')")
                try await click("mode-mini")
                try await waitFor("document.querySelector('.tinybar')")
                precondition(panel.minSize == panel.maxSize && panel.styleMask == fixedStyle)
                precondition(prefs.string(forKey: "lastExpandedMode") == "dock-left")
                try await click("expand")
                try await waitFor("document.querySelector('.docked-left')")
                precondition(panel.frame == expected)
                fixture = OrcaWindow(windowNumber: 11, cocoaRect: orcaRect.offsetBy(dx: 40, dy: 0))
                for _ in 0..<40 {
                    if panel.frame.minX == expected.minX + 40 { break }
                    try await Task.sleep(nanoseconds: 20_000_000)
                }
                precondition(panel.frame.minX == expected.minX + 40)
                if restoring {
                    let start = panel.frame
                    controller.handleHeaderDrag(start: start, delta: NSPoint(x: 80, y: 50), finished: false)
                    precondition(panel.frame == start && prefs.string(forKey: "mode") == "dock-left")
                    controller.handleHeaderDrag(start: start, delta: NSPoint(x: 105, y: 8), finished: true)
                    try await waitFor("document.getElementById('toast').textContent.includes('已切回自由小窗')")
                    precondition(panel.frame.minX == start.minX + 105)
                } else {
                    try await click("mode-float")
                }
                try await waitFor("document.querySelector('.floater:not(.docked-left) [data-action=toggle-pin]')")
                precondition(panel.styleMask == fixedStyle && panel.hasShadow)
                precondition(panel.frame.width == 272 && panel.frame.height == 440)
            }
            if scenario == "anchors" {
                try await waitFor("document.querySelector('[data-action=mode-mini]')")
                let atomic = try await web.evaluateJavaScript("""
                    (() => {
                      const sink = window.webkit.messageHandlers.bcc
                      const calls = []
                      Object.defineProperty(sink, 'postMessage', {configurable: true, value: msg => calls.push(msg)})
                      try {
                        document.querySelector('[data-action=mode-mini]').click()
                        return JSON.stringify(calls)
                      } finally { delete sink.postMessage }
                    })()
                    """)
                precondition(atomic as? String == #"[{"type":"setMode","mode":"mini","miniHeight":216}]"#)
                for edge in [HorizontalEdge.left, .right] {
                    let x = edge == .left ? visible.minX + 44 : visible.maxX - 330
                    panel.setFrameOrigin(NSPoint(x: x, y: visible.minY + 55))
                    try await click("mode-mini")
                    try await waitFor("document.querySelector('.tinybar') && innerWidth === 60 && innerHeight === 216")
                    precondition(panel.styleMask == fixedStyle && panel.minSize == panel.maxSize)
                    precondition(panel.level == .normal)
                    precondition(prefs.string(forKey: "anchorSide") == edge.rawValue)
                    let mini = panel.frame
                    precondition(mini.minX == (edge == .left ? visible.minX + 6 : visible.maxX - 66))
                    try await click("expand")
                    try await waitFor("document.querySelector('.floater') && innerWidth === 272")
                    precondition(panel.styleMask == fixedStyle && panel.minSize != panel.maxSize)
                    precondition(edge == .left ? panel.frame.minX == mini.minX : panel.frame.maxX == mini.maxX)
                }
            }
            if isFullHeightScenario {
                // Pure geometry checks: dynamic screen max height (no 860pt cap), small-screen clamp, toggleFullHeight expand/restore
                precondition(maxFloatHeight(forVisibleHeight: 1415) == 1403)
                precondition(maxFloatHeight(forVisibleHeight: 300) == kMinFloatHeight)
                let largeVisible = NSRect(x: 0, y: 25, width: 2560, height: 1415)
                let smallVisible = NSRect(x: 0, y: 0, width: 1280, height: 760)
                let tallFrame = NSRect(x: 2000, y: 100, width: 318, height: 1200)
                let clampedSmall = clampFrameToVisibleRect(tallFrame, visible: smallVisible)
                precondition(clampedSmall.height == 748)
                precondition(clampedSmall.minY >= smallVisible.minY + kFloatScreenEdgeInset)
                precondition(clampedSmall.maxY <= smallVisible.maxY - kFloatScreenEdgeInset)

                let normalFrame = NSRect(x: 2200, y: 600, width: 318, height: 568)
                let expanded = computeToggledFullHeightFrame(current: normalFrame, visible: largeVisible, preFullHeight: nil)
                precondition(expanded.expandedToFull == true)
                precondition(expanded.frame.height == 1403)
                precondition(expanded.frame.minY == largeVisible.minY + 6)
                precondition(expanded.frame.maxY == largeVisible.maxY - 6)
                precondition(expanded.frame.maxX == normalFrame.maxX)
                precondition(expanded.nextPreFullHeight == 568)

                let restored = computeToggledFullHeightFrame(current: expanded.frame, visible: largeVisible, preFullHeight: expanded.nextPreFullHeight)
                precondition(restored.expandedToFull == false)
                precondition(restored.frame.height == 568)
                precondition(restored.frame.maxY == expanded.frame.maxY)
                precondition(restored.frame.maxX == expanded.frame.maxX)

                // Live panel checks: restored height > 860 (clamped only by screen visibleFrame), dynamic maxSize.height
                let screenVis = (panel.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
                let liveMaxH = maxFloatHeight(forVisibleHeight: screenVis.height)
                precondition(panel.maxSize.height == liveMaxH)
                let expectedInitial = min(CGFloat(initialSavedHeight), liveMaxH)
                precondition(abs(panel.frame.height - expectedInitial) <= 1.0)

                try await waitFor("document.documentElement.dataset.theme === 'light' && document.querySelector('[data-resize-toggle-height]')")

                // Shrink panel to 520pt, double-click bottom edge to expand to full height, then double-click again to restore
                panel.setFrame(NSRect(x: panel.frame.origin.x, y: panel.frame.maxY - 520, width: 272, height: 520), display: true, animate: false)
                precondition(abs(panel.frame.height - 520) <= 1.0)
                _ = try await web.evaluateJavaScript("document.querySelector('[data-resize-toggle-height]').dispatchEvent(new MouseEvent('dblclick', {bubbles:true})); true")
                for _ in 0..<60 {
                    if abs(panel.frame.height - liveMaxH) <= 2.0 { break }
                    try await Task.sleep(nanoseconds: 25_000_000)
                }
                precondition(abs(panel.frame.height - liveMaxH) <= 2.0)

                _ = try await web.evaluateJavaScript("document.querySelector('[data-resize-toggle-height]').dispatchEvent(new MouseEvent('dblclick', {bubbles:true})); true")
                for _ in 0..<60 {
                    if abs(panel.frame.height - 520) <= 2.0 { break }
                    try await Task.sleep(nanoseconds: 25_000_000)
                }
                precondition(abs(panel.frame.height - 520) <= 2.0)
                expectedFinalHeight = Double(panel.frame.height)
            }

            try await waitFor("document.documentElement.dataset.theme === 'light' && document.querySelector('[data-action=close-window]')")
            if !startsExpanded {
                try await waitFor("document.querySelector('.tinybar')")
                precondition(panel.frame.width == kMiniWidth)
            }
            if !startsExpanded && scenario != "mini" {
                if scenario == "shortcut" {
                    _ = try await web.evaluateJavaScript("document.querySelector('[data-action=open-search]').click(); true")
                    try await waitFor("document.querySelector('#quickSearchInput')")
                    precondition(panel.frame.height == kMiniSearchHeight)
                }
                if scenario == "reopen" {
                    _ = controller.applicationShouldHandleReopen(app, hasVisibleWindows: true)
                } else {
                    bridge.onSSEEvent?("control", Data(#"{"action":"unknown"}"#.utf8))
                    precondition(prefs.string(forKey: "mode") == "mini")
                    bridge.onSSEEvent?("control", Data(#"{"action":"expand"}"#.utf8))
                }
                try await waitFor("document.querySelector('.floater .grip') && !document.querySelector('#searchBackdrop')")
                precondition(prefs.string(forKey: "mode") == "float")
            }
            precondition(panel.frame.width == (expectedMode == "mini" ? 60 : 272))
            if scenario == "shared" { try await checkSharedDOM() }
            let previous = expectedMode == "mini" ? "open-search" : "mode-mini"
            try await waitFor("""
                (() => {
                  const buttons = document.querySelectorAll('button[data-action=close-window]')
                  const button = buttons[0]
                  const rect = button.getBoundingClientRect()
                  return buttons.length === 1 && button.title === '关闭小窗' &&
                    button.getAttribute('aria-label') === '关闭小窗' &&
                    button.previousElementSibling.dataset.action === '\(previous)' &&
                    !button.nextElementSibling && rect.width >= 24 && rect.height >= 24 &&
                    rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
                })()
                """)
            // Require the close path itself to write every value, even if no
            // movement, theme change or pin toggle occurred during this launch.
            prefs.removePersistentDomain(forName: domain)
            closing = true
            let action = scenario == "shortcut"
                ? "document.dispatchEvent(new KeyboardEvent('keydown', {metaKey:true,code:'KeyW',cancelable:true}))"
                : "document.querySelector('[data-action=close-window] svg').dispatchEvent(new MouseEvent('click', {bubbles:true}))"
            _ = try await web.evaluateJavaScript(action)
        } catch {
            print("Window check failed: \(scenario) \(error.localizedDescription)")
            prefs.removePersistentDomain(forName: domain)
            exit(2)
        }
    }
    app.run()
}
