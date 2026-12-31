import AppKit
import ApplicationServices
import Carbon.HIToolbox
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
let kFloatScreenEdgeInset: CGFloat = 6
let kFullHeightSnapTolerance: CGFloat = 12
let kMiniWidth: CGFloat = 60
let kDefaultMiniHeight: CGFloat = 340
let kMiniSearchWidth: CGFloat = 318
let kMiniSearchHeight: CGFloat = 420
let kMinDockWidth: CGFloat = 220
let kMaxDockWidth: CGFloat = 360
let kDockBottomInset: CGFloat = 30
let kDockDetachDistance: CGFloat = 80
let kHotKeySignature: OSType = 0x42434342 // BCCB

enum HorizontalEdge: String { case left, right }

func resolveHorizontalAnchorEdge(frame: NSRect, visible: NSRect) -> HorizontalEdge {
    abs(frame.midX - visible.minX) < abs(frame.midX - visible.maxX) ? .left : .right
}

func computeAnchoredFrame(current: NSRect, size: NSSize, visible: NSRect,
                          edge: HorizontalEdge, snapToEdge: Bool) -> NSRect {
    let x: CGFloat
    if edge == .left {
        x = snapToEdge ? visible.minX + kFloatScreenEdgeInset : current.minX
    } else {
        x = (snapToEdge ? visible.maxX - kFloatScreenEdgeInset : current.maxX) - size.width
    }
    return clampFrameToVisibleRect(
        NSRect(x: x, y: current.maxY - size.height, width: size.width, height: size.height),
        visible: visible
    )
}

func cgRectToCocoaRect(_ cgRect: CGRect, primaryScreenHeight: CGFloat) -> NSRect {
    NSRect(x: cgRect.minX, y: primaryScreenHeight - cgRect.origin.y - cgRect.height,
           width: cgRect.width, height: cgRect.height)
}

private func fitDockFrame(_ frame: NSRect, in visible: NSRect) -> NSRect {
    let width = min(frame.width, visible.width)
    let height = min(frame.height, visible.height)
    return NSRect(x: max(visible.minX, min(frame.minX, visible.maxX - width)),
                  y: max(visible.minY, min(frame.minY, visible.maxY - height)),
                  width: width, height: height)
}

func computeDockLeftFrame(orcaRect: NSRect, dockWidth: CGFloat, topInset: CGFloat,
                          bottomInset: CGFloat, visibleRect: NSRect) -> NSRect {
    let width = min(max(kMinDockWidth, dockWidth), min(kMaxDockWidth, orcaRect.width * 0.45))
    let remaining = max(0, orcaRect.height - bottomInset)
    // Give back the navigation inset first. Even a 240pt-high Orca must keep its status bar.
    let height = min(remaining, max(240, remaining - topInset))
    let frame = NSRect(x: orcaRect.minX + 1, y: orcaRect.minY + bottomInset, width: width, height: height)
    return fitDockFrame(frame, in: visibleRect)
}

func computePeekPillFrame(orcaRect: NSRect, visibleRect: NSRect) -> NSRect {
    fitDockFrame(NSRect(x: orcaRect.minX + 10, y: orcaRect.minY + 38, width: 116, height: 32),
                 in: visibleRect)
}

// MARK: - Left wing. Layout is in Cocoa points. AX and persisted frames use Quartz.

func cocoaRectToCGRect(_ rect: NSRect, primaryScreenHeight: CGFloat) -> CGRect {
    CGRect(x: rect.minX, y: primaryScreenHeight - rect.maxY, width: rect.width, height: rect.height)
}

let kMinimumOrcaWidth: CGFloat = 640
let kSeamTolerance: CGFloat = 28

struct SideBySideLayout {
    let wingFrame: NSRect
    let targetOrcaFrame: NSRect?
    let needsSpaceOnLeft: Bool
}

func maximumWingWidth(_ visible: NSRect) -> CGFloat {
    min(kMaxDockWidth, floor(visible.width * 0.38))
}

func computeSideBySideLayout(orcaRect: NSRect, dockWidth: CGFloat, visibleRect v: NSRect,
                             canShift: Bool, resizingFrom left: CGFloat? = nil) -> SideBySideLayout {
    let width = min(max(kMinDockWidth, dockWidth), maximumWingWidth(v))
    let gap = orcaRect.minX - v.minX
    func wing(_ seam: CGFloat) -> NSRect {
        // A 1–2pt window-manager rounding difference must never put pixels over Orca.
        let w = min(width, max(0, seam - v.minX))
        // Exactly Orca's own top and height, even where it reaches behind the Dock.
        return NSRect(x: seam - w, y: orcaRect.minY, width: w, height: orcaRect.height)
    }
    if canShift && (gap < width - 2 || left != nil) {
        let x = max(v.minX, left ?? v.minX) + width
        let newWidth = max(kMinimumOrcaWidth, min(orcaRect.maxX, v.maxX) - x)
        if x + newWidth <= v.maxX, x != orcaRect.minX {
            let target = NSRect(x: x, y: orcaRect.minY, width: newWidth, height: orcaRect.height)
            return SideBySideLayout(wingFrame: wing(x), targetOrcaFrame: target, needsSpaceOnLeft: false)
        }
    }
    if gap >= width - 2 {
        return SideBySideLayout(wingFrame: wing(orcaRect.minX), targetOrcaFrame: nil, needsSpaceOnLeft: false)
    }
    // An untrusted client, an exclusive fullscreen Space, or a too-small display.
    let fallback = computeDockLeftFrame(orcaRect: orcaRect, dockWidth: width, topInset: 148,
                                        bottomInset: kDockBottomInset, visibleRect: v)
    return SideBySideLayout(wingFrame: fallback, targetOrcaFrame: nil, needsSpaceOnLeft: true)
}

struct OrcaShiftRecord: Codable, Equatable {
    let orcaPid: pid_t
    let windowNumber: Int
    let screenNumber: UInt32
    let originalCGX: CGFloat
    let originalCGWidth: CGFloat
    var dockedSeamCGX: CGFloat

    func matches(pid: pid_t, number: Int, screen: UInt32, frame: CGRect) -> Bool {
        orcaPid == pid && windowNumber == number && screenNumber == screen &&
            abs(frame.minX - dockedSeamCGX) <= kSeamTolerance
    }

    func restoredFrame(current: CGRect, pid: pid_t, number: Int, screen: UInt32) -> CGRect? {
        guard matches(pid: pid, number: number, screen: screen, frame: current) else { return nil }
        return CGRect(x: originalCGX, y: current.minY,
                      width: max(originalCGWidth, current.maxX - originalCGX), height: current.height)
    }
}

enum OrcaAction: String {
    case sidebar = "sidebar.left.toggle"
    case tasks = "view.tasks"
    case search = "sidebar.search.toggle"
}

enum OrcaCommandResult: Equatable {
    case success
    case failure(String)

    static func decode(_ result: Result<Data, Error>, for action: OrcaAction) -> Self {
        switch result {
        case .success(let data):
            // Only a matching acknowledgement counts, especially for sidebar toggles.
            struct Reply: Decodable { let ok: Bool; let action: String?; let message: String? }
            if let reply = try? JSONDecoder().decode(Reply.self, from: data) {
                if reply.ok && reply.action == action.rawValue { return .success }
                if !reply.ok, let hint = reply.message?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !hint.isEmpty { return .failure(hint) }
            }
            return .failure("指挥台返回了异常结果，请稍后重试")
        case .failure(let error):
            let e = error as NSError
            if e.domain == "BCCBridge" {
                switch e.code {
                case 1: return .failure("未连接到指挥台，请确认 Orca 已打开并启用插件")
                case 401, 403: return .failure("小窗授权已失效，请从 Orca 重新打开小窗")
                case 404, 501: return .failure("请更新指挥台插件并重新打开小窗")
                default: break
                }
            }
            if let network = error as? URLError {
                switch network.code {
                case .timedOut: return .failure("Orca 响应超时，请稍后重试")
                case .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet, .cannotFindHost:
                    return .failure("小窗与 Orca 连接中断，请确认指挥台插件正在运行")
                default: break
                }
            }
            return .failure("指挥台暂时无法执行操作，请稍后重试")
        }
    }
}

typealias OrcaCommandHandler = (OrcaAction, @escaping (OrcaCommandResult) -> Void) -> Void

enum NativeSidebarState: String, Codable { case expanded, collapsed, unknown }

struct SidebarSession: Codable {
    let pid: pid_t
    let number: Int
    var didAutoCollapseNativeSidebar = false

    func matches(_ window: OrcaWindow) -> Bool {
        pid == window.pid && number == window.windowNumber
    }
}

struct OrcaAXWindow {
    let isFullScreen: Bool
    let readSidebar: () -> NativeSidebarState
    let setSize: (CGSize) -> Bool
    let setPosition: (CGPoint) -> Bool

    enum Adjustment: String, Codable { case shift, restore }

    // AX returns success when the request is accepted, before Electron's macOS
    // window animation has finished. A following size write can cancel a move.
    // Wait for actual CG bounds between steps, without blocking the main loop.
    func adjust(_ adjustment: Adjustment, to target: CGRect, read: @escaping () -> CGRect?,
                canWrite: @escaping () -> Bool, completion: @escaping (Bool) -> Void) {
        guard !isFullScreen else { completion(false); return }
        enum Step { case size, position }
        let steps: [Step] = adjustment == .shift ? [.size, .position, .size] : [.position, .size]
        func next(_ index: Int) {
            guard index < steps.count else { completion(true); return }
            guard canWrite(), let before = read() else { completion(false); return }
            let step = steps[index]
            // Preserve the live Y/height even if the OS adjusted a previously
            // maximized window to the current Dock inset during the first write.
            var requested = target
            requested.origin.y = before.minY
            requested.size.height = before.height
            if adjustment == .shift && index == 0 && requested.width > before.width {
                // Expanding leftward: the wider size won't fit until after moving.
                requested.size.width = before.width
            }
            let accepted = step == .size ? setSize(requested.size) : setPosition(requested.origin)
            guard accepted else { completion(false); return }
            let deadline = ProcessInfo.processInfo.systemUptime + 0.85
            func check() {
                guard let current = read() else { completion(false); return }
                let difference = step == .size ? current.width - requested.width : current.minX - requested.minX
                if abs(difference) < 0.5 {
                    next(index + 1)
                } else if ProcessInfo.processInfo.systemUptime >= deadline {
                    completion(false)
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0 / 60, execute: check)
                }
            }
            check()
        }
        next(0)
    }
}

struct OrcaAccessibility {
    var trusted: () -> Bool = {
        let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        return AXIsProcessTrustedWithOptions([prompt: false] as CFDictionary)
    }
    var mouseDown: () -> Bool = { NSEvent.pressedMouseButtons != 0 }
    var window: (pid_t, CGRect) -> OrcaAXWindow? = OrcaAccessibility.matchWindow

    private static func attribute(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
    }

    private static func bounds(_ el: AXUIElement) -> CGRect? {
        guard let origin = attribute(el, kAXPositionAttribute), CFGetTypeID(origin) == AXValueGetTypeID(),
              let size = attribute(el, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var p = CGPoint.zero, s = CGSize.zero
        guard AXValueGetValue(origin as! AXValue, .cgPoint, &p),
              AXValueGetValue(size as! AXValue, .cgSize, &s) else { return nil }
        return CGRect(origin: p, size: s)
    }

    // No private window-number API. Only accept a unique, unminimized AX window
    // whose public bounds match the selected Core Graphics window in this PID.
    static func matchWindow(pid: pid_t, rect: CGRect) -> OrcaAXWindow? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        guard let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] else { return nil }
        let matches = windows.filter { item in
            guard let frame = bounds(item), !framesDiffer(rect, frame),
                  attribute(item, kAXMinimizedAttribute) as? Bool == false else { return false }
            return true
        }
        guard matches.count == 1, let win = matches.first,
              let fullScreen = attribute(win, "AXFullScreen") as? Bool else { return nil }
        AXUIElementSetMessagingTimeout(win, 0.12)
        return OrcaAXWindow(isFullScreen: fullScreen, readSidebar: {
            guard attribute(win, kAXMainAttribute) as? Bool == true else { return .unknown }
            return sidebarState(app: app, window: win, rect: rect)
        }, setSize: { size in
            var size = size
            guard let value = AXValueCreate(.cgSize, &size) else { return false }
            return AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, value) == .success
        }, setPosition: { point in
            var point = point
            guard let value = AXValueCreate(.cgPoint, &point) else { return false }
            return AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, value) == .success
        })
    }

    private static func sidebarState(app: AXUIElement, window: AXUIElement, rect: CGRect) -> NativeSidebarState {
        // Electron reports AXExpanded=false on the toggle in BOTH states. Require
        // multiple actual navigation controls, or a positive collapsed-rail shape.
        var markers = Set<String>()
        var hit: AXUIElement?
        for y: CGFloat in [65, 102, 137] {
            var el: AXUIElement?
            guard AXUIElementCopyElementAtPosition(app, Float(rect.minX + 42), Float(rect.minY + y), &el) == .success,
                  let el, let owner = attribute(el, kAXWindowAttribute), CFEqual(owner, window) else { continue }
            hit = el
            guard attribute(el, kAXRoleAttribute) as? String == kAXButtonRole,
                  let f = bounds(el), (0..<80).contains(f.minX - rect.minX),
                  f.width >= 90, f.width < rect.width * 0.7 else { continue }
            let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
                .compactMap { attribute(el, $0) as? String }.map { $0.lowercased() }
            for label in labels {
                if label.hasPrefix("搜索 bot") || label.hasPrefix("search bot") || label == "搜索" || label == "search" {
                    markers.insert("search")
                }
                if ["任务", "tasks"].contains(label) { markers.insert("tasks") }
                if ["自动化", "automations", "automation"].contains(label) { markers.insert("automation") }
            }
        }
        if markers.count >= 2 { return .expanded }
        guard markers.isEmpty else { return .unknown }
        // In collapsed Orca the title bar and a 1pt vertical rail are siblings.
        // Missing labels alone (e.g. a dialog, a slow AX tree) never imply closed.
        for _ in 0..<18 {
            guard let element = hit, let parent = attribute(element, kAXParentAttribute),
                  CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
            hit = (parent as! AXUIElement)
            guard let f = bounds(element), abs(f.minX - rect.minX) <= 1, f.width >= rect.width - 1,
                  let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] else { continue }
            for child in children.prefix(12) {
                guard let r = bounds(child), abs(r.minX - rect.minX) <= 1, abs(r.minY - rect.minY) <= 1,
                      (130...480).contains(r.width), r.height > rect.height * 0.7,
                      let contents = attribute(child, kAXChildrenAttribute) as? [AXUIElement] else { continue }
                let frames = contents.prefix(6).compactMap(bounds)
                let title = frames.contains { $0.width >= 130 && (25...48).contains($0.height) }
                let rail = frames.contains { $0.width <= 2 && $0.height > rect.height * 0.7 }
                if title && rail { return .collapsed }
            }
        }
        return .unknown
    }
}

struct OrcaWindow: Equatable {
    let windowNumber: Int
    let cocoaRect: NSRect
    var pid: pid_t = 0
}

// The list runs front to back. Clicking Orca while it is already the active app
// raises its window without any notification, and its shadow then falls on ours.
func isWindow(_ number: Int, below host: Int, in windows: [[String: Any]]) -> Bool {
    let order = windows.compactMap { $0[kCGWindowNumber as String] as? Int }
    guard let mine = order.firstIndex(of: number), let other = order.firstIndex(of: host) else { return false }
    return mine > other
}

// Window names and pixels are unnecessary. Bounds, layer and owner PID are public metadata.
func largestOrcaWindow(in windows: [[String: Any]], pid: pid_t, primaryScreenHeight: CGFloat) -> OrcaWindow? {
    var largest: OrcaWindow?
    var largestArea: CGFloat = 0
    for window in windows {
        guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
              window[kCGWindowLayer as String] as? Int == 0,
              window[kCGWindowIsOnscreen as String] as? Bool != false,
              let number = window[kCGWindowNumber as String] as? Int,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds),
              rect.width >= 300, rect.height >= 240,
              rect.width * rect.height > largestArea else { continue }
        largestArea = rect.width * rect.height
        largest = OrcaWindow(windowNumber: number,
                             cocoaRect: cgRectToCocoaRect(rect, primaryScreenHeight: primaryScreenHeight), pid: pid)
    }
    return largest
}

func framesDiffer(_ a: NSRect, _ b: NSRect) -> Bool {
    abs(a.minX - b.minX) > 1 || abs(a.minY - b.minY) > 1 ||
        abs(a.width - b.width) > 1 || abs(a.height - b.height) > 1
}

func expandedMode(savedMode: String?, lastExpandedMode: String?) -> String {
    // A first launch joins Orca (or its screen edge). Any earlier choice is kept.
    if savedMode == nil && lastExpandedMode == nil { return "dock-left" }
    if let savedMode, savedMode == "dock-left" || savedMode == "float" { return savedMode }
    return lastExpandedMode == "dock-left" ? "dock-left" : "float"
}

func shouldOpenTrayMenu(eventType: NSEvent.EventType?, modifiers: NSEvent.ModifierFlags) -> Bool {
    eventType == .rightMouseUp || !modifiers.intersection([.option, .control]).isEmpty
}

func maxFloatHeight(forVisibleHeight visibleHeight: CGFloat) -> CGFloat {
    return max(kMinFloatHeight, visibleHeight - kFloatScreenEdgeInset * 2)
}

func maxFloatHeight(for screen: NSScreen?) -> CGFloat {
    let target = screen ?? NSScreen.main ?? NSScreen.screens.first
    let visibleHeight = target?.visibleFrame.height ?? 900
    return maxFloatHeight(forVisibleHeight: visibleHeight)
}

func clampFrameToVisibleRect(_ rect: NSRect, visible: NSRect) -> NSRect {
    let inset = kFloatScreenEdgeInset
    var out = rect
    out.size.width = min(out.size.width, max(kMiniWidth, visible.width - inset * 2))
    out.size.height = min(out.size.height, max(180, visible.height - inset * 2))
    if out.maxX > visible.maxX - inset { out.origin.x = visible.maxX - inset - out.width }
    if out.minX < visible.minX + inset { out.origin.x = visible.minX + inset }
    if out.maxY > visible.maxY - inset { out.origin.y = visible.maxY - inset - out.height }
    if out.minY < visible.minY + inset { out.origin.y = visible.minY + inset }
    return out
}

func isFrameAtFullHeight(_ frame: NSRect, visibleHeight: CGFloat) -> Bool {
    return maxFloatHeight(forVisibleHeight: visibleHeight) - frame.height <= kFullHeightSnapTolerance
}

func computeToggledFullHeightFrame(current: NSRect, visible: NSRect, preFullHeight: CGFloat?) -> (frame: NSRect, nextPreFullHeight: CGFloat?, expandedToFull: Bool) {
    let fullH = maxFloatHeight(forVisibleHeight: visible.height)
    let inset = kFloatScreenEdgeInset
    if !isFrameAtFullHeight(current, visibleHeight: visible.height) {
        let desired = NSRect(
            x: current.origin.x,
            y: visible.minY + inset,
            width: current.width,
            height: fullH
        )
        return (clampFrameToVisibleRect(desired, visible: visible), current.height, true)
    } else {
        let candidate = (preFullHeight != nil && fullH - preFullHeight! > kFullHeightSnapTolerance)
            ? preFullHeight!
            : kDefaultFloatHeight
        let restoreH = max(kMinFloatHeight, min(candidate, fullH))
        let desired = NSRect(
            x: current.maxX - current.width,
            y: current.maxY - restoreH,
            width: current.width,
            height: restoreH
        )
        return (clampFrameToVisibleRect(desired, visible: visible), preFullHeight, false)
    }
}

struct BridgeInfo: Codable, Equatable {
    let version: Int
    let port: Int
    let token: String
    let pid: Int?
    let orcaAppPath: String?
    let hostOrcaPid: pid_t?
    let bridgeAxTrusted: Bool?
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

    // WKWebView posts startDrag asynchronously. Keep the real mouse-down until mouse-up
    // instead of relying on NSApp.currentEvent still being the original event.
    private var mouseDown: (location: NSPoint, frame: NSRect)?
    private var trackingHeader = false
    var onHeaderDrag: ((NSRect, NSPoint, Bool) -> Void)?
    var onMouseDown: (() -> Void)?

    // A docked frame is computed from Orca's. AppKit must not nudge it back
    // inside the visible area while both windows are being dragged.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    func beginHeaderDrag() {
        trackingHeader = mouseDown != nil
    }

    private func screenPoint(for event: NSEvent) -> NSPoint {
        // An event can already be queued when the previous drag moved the panel.
        // Its Quartz position is absolute, unlike the cached window-local point.
        if let point = event.cgEvent?.location, let height = NSScreen.screens.first?.frame.height {
            return NSPoint(x: point.x, y: height - point.y)
        }
        return convertPoint(toScreen: event.locationInWindow)
    }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown {
            mouseDown = (screenPoint(for: event), frame)
            trackingHeader = false
            onMouseDown?()
        } else if event.type == .leftMouseDragged || event.type == .leftMouseUp {
            let finished = event.type == .leftMouseUp
            if trackingHeader, let start = mouseDown {
                let point = screenPoint(for: event)
                let delta = NSPoint(x: point.x - start.location.x, y: point.y - start.location.y)
                onHeaderDrag?(start.frame, delta, finished)
            }
            if finished { mouseDown = nil; trackingHeader = false }
        }
        super.sendEvent(event)
    }
}

// WebKit follows the pointer only in the key window. After every jump that is
// Orca, so the page is told where the pointer is while it is over this window.
final class PointerWatch: NSResponder {
    private weak var view: NSView?
    private var lastSent: TimeInterval = 0
    private var inside = false
    var onMove: ((NSPoint?) -> Void)?

    func attach(to view: NSView) {
        self.view = view
        view.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                            owner: self))
    }

    func report(_ point: NSPoint?, keyWindow: Bool, now: TimeInterval) {
        if let point = point, !keyWindow {
            guard now - lastSent >= 0.03 else { return }
            lastSent = now
            inside = true
            onMove?(point)
        } else if point == nil, inside {
            inside = false
            lastSent = 0
            onMove?(nil)
        }
    }

    override func mouseEntered(with event: NSEvent) { mouseMoved(with: event) }
    override func mouseMoved(with event: NSEvent) {
        guard let view = view, let window = view.window else { return }
        var point = view.convert(event.locationInWindow, from: nil)
        if !view.isFlipped { point.y = view.bounds.height - point.y }
        report(point, keyWindow: window.isKeyWindow, now: event.timestamp)
    }
    override func mouseExited(with event: NSEvent) { report(nil, keyWindow: false, now: event.timestamp) }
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

    // Lets the plugin notice that this window predates its sources.
    private let buildQuery = floatSourceDigest(Bundle.main.bundleURL).map { "&build=\($0)" } ?? ""

    private(set) var currentBridge: BridgeInfo?
    var discoveredOrcaPath: String? { (currentBridge ?? loadDiscovery())?.orcaAppPath }
    var discoveredHostPID: pid_t? { (currentBridge ?? loadDiscovery())?.hostOrcaPid }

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

    func runOrcaCommand(_ action: OrcaAction, completion: @escaping (OrcaCommandResult) -> Void) {
        postJSON(path: "/orca-command", body: ["action": action.rawValue]) { result in
            completion(.decode(result, for: action))
        }
    }

    func request(path: String, body: Data? = nil, mayRetry: Bool = true,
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
              let url = URL(string: "http://127.0.0.1:\(info.port)/events?snapshot=1&client=float\(buildQuery)") else {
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

    private var mode = "float" // "float" | "mini" | "dock-left"
    private var lastExpandedMode = "float"
    private var peekingNative = false
    private var dockWidth: CGFloat = 256
    private let accessibility: OrcaAccessibility
    private let runCommand: OrcaCommandHandler
    private var commandBridgeReady = false
    private let wingTransport: WingTransport?
    private var hostOrcaPid: pid_t?
    private var localAxTrusted = false
    private var bridgeAxTrusted = false
    private var effectiveAxTrusted: Bool { localAxTrusted || bridgeAxTrusted }
    private var nextBridgeCheck: TimeInterval = 0
    private var trustQuery = 0
    private var checkingBridge = false
    private var pendingPermissionAction: String?
    private var requestedPermission = false
    private var nextTrustCheck: TimeInterval = 0
    private var sideBySide = false
    private var needsSpaceOnLeft = false
    private var wingWidthLimit: CGFloat = kMaxDockWidth
    private var liveWingLeft: CGFloat?
    private var writingAX = false
    private var restoreAfterShift = false
    private var pendingDividerLeft: CGFloat?
    private var axWriteCooldown: TimeInterval = 0
    private var lastResizeWrite: TimeInterval = 0
    private var lastBlockedTarget: NSRect?
    private var shiftRecord: OrcaShiftRecord? {
        didSet {
            if let record = shiftRecord, let data = try? JSONEncoder().encode(record) {
                defaults.set(data, forKey: "orcaShiftRecord")
            } else { defaults.removeObject(forKey: "orcaShiftRecord") }
        }
    }
    private var sidebarSession: SidebarSession? {
        didSet {
            if let session = sidebarSession, let data = try? JSONEncoder().encode(session) {
                defaults.set(data, forKey: "wingSidebarSession")
            } else { defaults.removeObject(forKey: "wingSidebarSession") }
        }
    }
    private var sidebarPending = false
    private var afterSidebarChange: (() -> Void)?
    private var terminating = false
    private var waitingForRestoreOnQuit = false
    private var globalHotkeyEnabled = true
    private var hotkeyRef: EventHotKeyRef?
    private var keysHotkeyRef: EventHotKeyRef?
    private var hotkeyHandler: EventHandlerRef?
    let pointerWatch = PointerWatch()
    private var layoutPref = DockLayoutPreference.auto
    private var drawerActive = false
    private var drawerOpen = false
    private var drawerPinned = false
    private var drawerEntered = false
    private var drawerOutsideSince: TimeInterval?
    private var drawerDwell: DispatchWorkItem?
    private var drawerWatch: Timer?
    private var drawerFrames: DrawerFrames?
    private var drawerSlide = 0
    private var drawerGrace: TimeInterval = 0
    private var drawerHandle: DrawerHandleView?
    private var searchOpen = false
    private var hostCoversWing = false
    private var menuOpen = false
    private var fullScreenProbe: (window: OrcaWindow, value: Bool)?
    private var seamBacking: SeamBacking?
    private var mouseMonitor: Any?
    private var trackUntil: TimeInterval = 0
    private var hostMotion = HostMotion()
    private var hostTheme: String?
    private var layoutMenuItems: [NSMenuItem] = []
    var pointer: () -> NSPoint = { NSEvent.mouseLocation }
    private var dockTimer: Timer?
    private var dockTarget: OrcaWindow?
    private var dockFrontmostPID: pid_t?
    private var axObserver: AXObserver?
    private var axPID: pid_t?
    private var nextAXCheck: TimeInterval = 0
    private var lastAXFrame: TimeInterval = 0
    private var pendingAXFrame: DispatchWorkItem?
    private var pendingDockFocus: DispatchWorkItem?
    private var anchorSide: HorizontalEdge = .right
    private var draggingHeader = false
    private var detachedDuringDrag = false
    private var trayMenu = NSMenu()
    private var dockMenuItem: NSMenuItem?
    private var peekMenuItem: NSMenuItem?
    private var tasksMenuItem: NSMenuItem?
    private var hotkeyMenuItem: NSMenuItem?
    private let windowProvider: (() -> OrcaWindow?)?
    private var pinned: Bool = true
    private var themePref: String = "system" // "system" | "dark" | "light"
    private var isSearchExpandedFromMini: Bool = false
    private var miniHeight: CGFloat = kDefaultMiniHeight
    private var savedFloatSize = NSSize(width: kDefaultFloatWidth, height: kDefaultFloatHeight)
    private var preFullHeight: CGFloat?
    private var webReady = false
    private var latestOrcaAppPath: String?
    private var cachedOrcaApp: NSRunningApplication?
    private var lastSnapshotAt: Date?
    private var avatarAssetsHash: String?
    private var fetchingSnapshot = false
    private var suppressFrameSave = false

    private var pinMenuItem: NSMenuItem?
    private var modeMenuItem: NSMenuItem?
    private var fullHeightMenuItem: NSMenuItem?
    private var themeSystemMenuItem: NSMenuItem?
    private var themeLightMenuItem: NSMenuItem?
    private var themeDarkMenuItem: NSMenuItem?

    init(options: LaunchOptions, defaults: UserDefaults = .standard, bridge: BridgeClient = BridgeClient(),
         windowProvider: (() -> OrcaWindow?)? = nil, accessibility: OrcaAccessibility? = nil,
         commandHandler: OrcaCommandHandler? = nil,
         wingTransport: WingTransport? = nil) {
        self.options = options
        self.defaults = defaults
        self.bridge = bridge
        self.windowProvider = windowProvider
        // Test windows must never inspect, move or send commands to the user's Orca.
        self.accessibility = accessibility ?? (windowProvider == nil ? OrcaAccessibility()
            : OrcaAccessibility(trusted: { false }, mouseDown: { false }, window: { _, _ in nil }))
        self.runCommand = commandHandler ?? bridge.runOrcaCommand
        self.commandBridgeReady = commandHandler != nil
        self.wingTransport = wingTransport ?? (windowProvider == nil ? WingTransport(client: bridge) : nil)
        self.hostOrcaPid = wingTransport != nil ? windowProvider?()?.pid : nil
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        _ = prepareFloatingPanel()
        setupMainMenu()
        setupStatusBarItem()
        updateGlobalHotkey()
        observeSystemAppearance()
        observeRemoteControl()

        persistPreferences()
        if options.modeOverride == "float" || options.modeOverride == "dock-left" {
            expandAndFocusWindow()
        } else {
            applyModeGeometry(animated: false)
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

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        terminating = true
        let wait = sidebarPending || sidebarSession?.didAutoCollapseNativeSidebar == true || writingAX || shiftRecord != nil
        waitingForRestoreOnQuit = wait
        finishDockSession()
        guard wait else { return .terminateNow }
        // A dead worker must not prevent quitting. Never repeat an ambiguous toggle.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in self?.finishQuit(force: true) }
        return .terminateLater
    }

    private func finishQuit(force: Bool = false) {
        guard waitingForRestoreOnQuit, force || (!sidebarPending && !writingAX && shiftRecord == nil) else { return }
        waitingForRestoreOnQuit = false
        NSApp.reply(toApplicationShouldTerminate: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        if !terminating { terminating = true; finishDockSession() }
        pollTimer?.invalidate()
        stopDockTracking()
        unregisterGlobalHotkey()
        bridge.stop()
        appearanceObservation?.invalidate()
        DistributedNotificationCenter.default().removeObserver(self)
    }

    // MARK: - Preferences

    private func restorePreferences() {
        requestedPermission = defaults.bool(forKey: "wingPermissionRequested")
        let savedMode = defaults.string(forKey: "mode")
        lastExpandedMode = expandedMode(savedMode: savedMode, lastExpandedMode: defaults.string(forKey: "lastExpandedMode"))
        mode = savedMode == "mini" ? "mini" : lastExpandedMode
        layoutPref = defaults.string(forKey: "dockLayout").flatMap(DockLayoutPreference.init(rawValue:)) ?? .auto
        drawerPinned = defaults.bool(forKey: "drawerPinned")
        if let scheme = defaults.string(forKey: "orcaColorScheme"), ["dark", "light"].contains(scheme) { hostTheme = scheme }
        if let side = defaults.string(forKey: "anchorSide").flatMap(HorizontalEdge.init(rawValue:)) { anchorSide = side }
        if defaults.object(forKey: "dockWidth") != nil {
            dockWidth = min(kMaxDockWidth, max(kMinDockWidth, CGFloat(defaults.double(forKey: "dockWidth"))))
        }
        if let data = defaults.data(forKey: "orcaShiftRecord") {
            shiftRecord = try? JSONDecoder().decode(OrcaShiftRecord.self, from: data)
        }
        if let data = defaults.data(forKey: "wingSidebarSession") {
            sidebarSession = try? JSONDecoder().decode(SidebarSession.self, from: data)
        }
        if defaults.object(forKey: "globalHotkeyEnabled") != nil {
            globalHotkeyEnabled = defaults.bool(forKey: "globalHotkeyEnabled")
        }
        if defaults.object(forKey: "miniHeight") != nil {
            miniHeight = max(216, min(520, CGFloat(defaults.double(forKey: "miniHeight"))))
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
        if fh >= Double(kMinFloatHeight) {
            savedFloatSize.height = CGFloat(fh)
        }

        // Older plugins already launch with --mode float to request the expanded window.
        if options.modeOverride == "float" { mode = lastExpandedMode }
        if options.modeOverride == "dock-left" { mode = "dock-left"; lastExpandedMode = mode }
        if options.modeOverride == "mini" { mode = "mini" }
        if let ovTheme = options.themeOverride, ["system", "dark", "light"].contains(ovTheme) {
            themePref = ovTheme
        }
    }

    private func persistPreferences() {
        defaults.set(mode, forKey: "mode")
        defaults.set(lastExpandedMode, forKey: "lastExpandedMode")
        defaults.set(Double(dockWidth), forKey: "dockWidth")
        defaults.set(layoutPref.rawValue, forKey: "dockLayout")
        defaults.set(drawerPinned, forKey: "drawerPinned")
        defaults.set(globalHotkeyEnabled, forKey: "globalHotkeyEnabled")
        defaults.set(Double(miniHeight), forKey: "miniHeight")
        defaults.set(pinned, forKey: "pinned")
        defaults.set(themePref, forKey: "themePref")
        defaults.set(Double(savedFloatSize.width), forKey: "floatWidth")
        defaults.set(Double(savedFloatSize.height), forKey: "floatHeight")
    }

    private func persistWindowAnchor(_ frame: NSRect) {
        guard !suppressFrameSave, mode != "dock-left", !isSearchExpandedFromMini else { return }
        if let visible = resolveScreen(for: frame)?.visibleFrame {
            anchorSide = resolveHorizontalAnchorEdge(frame: frame, visible: visible)
        }
        defaults.set(anchorSide.rawValue, forKey: "anchorSide")
        defaults.set(Double(frame.minX), forKey: "anchorLeftX")
        defaults.set(Double(frame.maxX), forKey: "anchorRightX")
        defaults.set(Double(frame.maxY), forKey: "anchorTopY")
        if mode == "float" {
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
            btn.toolTip = "Bot 指挥台 · 单击展开或收起，右键打开设置"
            btn.setAccessibilityLabel("Bot 指挥台")
            btn.setAccessibilityHelp(btn.toolTip)
            btn.target = self
            btn.action = #selector(handleStatusBarClick(_:))
            btn.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        let menu = trayMenu
        menu.addItem(withTitle: "显示 / 聚焦小窗", action: #selector(expandAndFocusWindow), keyEquivalent: "")
        menu.addItem(withTitle: "快速查找 (⌘K)", action: #selector(triggerQuickSearchFromMenu), keyEquivalent: "k")
        menu.addItem(withTitle: "按键直达 (⌥⇧J)", action: #selector(openWallKeys), keyEquivalent: "")
        hotkeyMenuItem = menu.addItem(withTitle: "全局快捷键 (⌥⇧B、⌥⇧J)", action: #selector(toggleGlobalHotkey), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())

        dockMenuItem = menu.addItem(withTitle: "融合左侧", action: #selector(toggleDockFromMenu), keyEquivalent: "")
        let layoutRoot = NSMenuItem(title: "左侧布局", action: nil, keyEquivalent: "")
        layoutRoot.submenu = makeLayoutMenu()
        menu.addItem(layoutRoot)
        peekMenuItem = menu.addItem(withTitle: "切换原生栏", action: #selector(toggleNativeSidebar), keyEquivalent: "")
        tasksMenuItem = menu.addItem(withTitle: "打开 Orca 项目任务", action: #selector(showTasks), keyEquivalent: "")
        let modeItem = NSMenuItem(title: "切换为迷你头像条", action: #selector(toggleModeFromMenu), keyEquivalent: "m")
        modeMenuItem = modeItem
        menu.addItem(modeItem)

        let fullHeightItem = NSMenuItem(title: "贴齐屏幕满高", action: #selector(toggleFullHeightFromMenu), keyEquivalent: "")
        fullHeightMenuItem = fullHeightItem
        menu.addItem(fullHeightItem)

        let pinItem = NSMenuItem(title: "始终置顶", action: #selector(togglePinnedFromMenu), keyEquivalent: "")
        pinMenuItem = pinItem
        menu.addItem(pinItem)

        let themeMenu = NSMenu()
        let tSys = NSMenuItem(title: "跟随 Orca（自动深浅）", action: #selector(setThemeSystem), keyEquivalent: "")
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

        for item in menu.items + themeMenu.items where item.action != nil { item.target = self }
        statusItem.menu = nil
        syncMenuStates()
    }

    // One set of choices for the tray and for a right click on the title bar.
    private func makeLayoutMenu() -> NSMenu {
        let menu = NSMenu(title: "左侧布局")
        for choice in DockLayoutPreference.allCases {
            let item = NSMenuItem(title: choice.title, action: #selector(chooseLayout(_:)), keyEquivalent: "")
            item.representedObject = choice.rawValue
            item.target = self
            item.state = layoutPref == choice ? .on : .off
            menu.addItem(item)
            layoutMenuItems.append(item)
        }
        return menu
    }

    @objc private func chooseLayout(_ sender: NSMenuItem) {
        guard let choice = (sender.representedObject as? String).flatMap(DockLayoutPreference.init(rawValue:)) else { return }
        setLayout(choice)
    }

    func setLayout(_ choice: DockLayoutPreference) {
        layoutPref = choice
        lastBlockedTarget = nil
        persistPreferences()
        if mode != "dock-left" { setMode("dock-left", animated: false) }
        else { syncDock(forceOrder: true, forceGeometry: true) }
        focusExpandedWindow()
        syncMenuStates()
        if choice == .wing && drawerActive {
            sendToWeb(["type": "toast", "message": "全屏时先用抽屉，退出全屏后自动连体"])
        }
    }

    private func popLayoutMenu() {
        guard let view = panel.contentView else { return }
        let menu = makeLayoutMenu()
        menuOpen = true
        menu.popUp(positioning: nil, at: view.convert(panel.convertPoint(fromScreen: pointer()), from: nil), in: view)
        menuOpen = false
        layoutMenuItems.removeAll { $0.menu === menu }
    }

    @objc private func handleStatusBarClick(_ sender: NSStatusBarButton) {
        let event = NSApp.currentEvent
        let modifiers = (event?.modifierFlags ?? []).union(NSEvent.modifierFlags)
        if shouldOpenTrayMenu(eventType: event?.type, modifiers: modifiers) {
            syncMenuStates()
            // Attached only for this click, so a plain click keeps toggling.
            statusItem.menu = trayMenu
            sender.performClick(nil)
            statusItem.menu = nil
        } else {
            toggleVisibility()
        }
    }

    private func unregisterGlobalHotkey() {
        if let ref = hotkeyRef { UnregisterEventHotKey(ref) }
        if let ref = keysHotkeyRef { UnregisterEventHotKey(ref) }
        if let handler = hotkeyHandler { RemoveEventHandler(handler) }
        hotkeyRef = nil
        keysHotkeyRef = nil
        hotkeyHandler = nil
    }

    private func updateGlobalHotkey() {
        unregisterGlobalHotkey()
        defer { syncMenuStates() }
        guard globalHotkeyEnabled else { return }
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let target = GetApplicationEventTarget()
        let context = Unmanaged.passUnretained(self).toOpaque()
        let status = InstallEventHandler(target, { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            var key = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &key) == noErr,
                  key.signature == kHotKeySignature, key.id == 1 || key.id == 2 else { return OSStatus(eventNotHandledErr) }
            let controller = Unmanaged<AppDelegate>.fromOpaque(context).takeUnretainedValue()
            if key.id == 2 { controller.openWallKeys() } else { controller.toggleVisibility() }
            return noErr
        }, 1, &spec, context, &hotkeyHandler)
        guard status == noErr else { return }
        let key = EventHotKeyID(signature: kHotKeySignature, id: 1)
        if RegisterEventHotKey(UInt32(kVK_ANSI_B), UInt32(optionKey | shiftKey), key, target, 0, &hotkeyRef) != noErr {
            unregisterGlobalHotkey()
            return
        }
        // Another app may own this one. The button in the window still works.
        RegisterEventHotKey(UInt32(kVK_ANSI_J), UInt32(optionKey | shiftKey),
                            EventHotKeyID(signature: kHotKeySignature, id: 2), target, 0, &keysHotkeyRef)
    }

    @objc private func toggleGlobalHotkey() {
        globalHotkeyEnabled.toggle()
        persistPreferences()
        updateGlobalHotkey()
    }

    private func syncMenuStates() {
        let docked = mode == "dock-left"
        dockMenuItem?.title = docked ? "切回自由小窗" : "融合左侧"
        peekMenuItem?.isHidden = !docked
        peekMenuItem?.title = peekingNative ? "返回指挥台" : "切换原生栏"
        tasksMenuItem?.isHidden = !docked
        let engine = localAxTrusted ? "小窗已授权" : bridgeAxTrusted ? "Orca 已授权" : "未授权"
        let help = "Bot 指挥台 · 单击展开或收起，右键打开设置" + (docked ? " · 自动让位" + engine : "")
        statusItem?.button?.toolTip = help
        statusItem?.button?.setAccessibilityHelp(help)
        hotkeyMenuItem?.state = globalHotkeyEnabled ? .on : .off
        hotkeyMenuItem?.toolTip = globalHotkeyEnabled && hotkeyRef == nil ? "快捷键暂不可用，可关闭后重新开启" : nil
        pinMenuItem?.isHidden = docked
        pinMenuItem?.state = pinned ? .on : .off
        modeMenuItem?.title = mode == "mini" || (drawerActive && !drawerOpen) ? "展开指挥台"
            : drawerActive ? "收起到屏幕左缘" : "收起为迷你头像条"
        for item in layoutMenuItems { item.state = item.representedObject as? String == layoutPref.rawValue ? .on : .off }
        fullHeightMenuItem?.isHidden = docked
        let atFull: Bool
        if mode == "float", let p = panel {
            let screen = resolveScreen(for: p.frame)
            let visH = screen?.visibleFrame.height ?? 900
            atFull = isFrameAtFullHeight(p.frame, visibleHeight: visH)
        } else {
            atFull = false
        }
        fullHeightMenuItem?.title = atFull ? "恢复原高度" : "贴齐屏幕满高"
        themeSystemMenuItem?.state = themePref == "system" ? .on : .off
        themeLightMenuItem?.state = themePref == "light" ? .on : .off
        themeDarkMenuItem?.state = themePref == "dark" ? .on : .off
    }

    // MARK: - Floating Panel & WKWebView

    private func resolveScreen(for rect: NSRect? = nil) -> NSScreen? {
        if let rect = rect {
            let screens = NSScreen.screens.filter { $0.frame.intersects(rect) }
            if let hit = screens.max(by: {
                let a = $0.frame.intersection(rect), b = $1.frame.intersection(rect)
                return a.width * a.height < b.width * b.height
            }) { return hit }
        }
        if let p = panel, let screen = p.screen {
            return screen
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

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

        let savedX = anchorSide == .left && defaults.object(forKey: "anchorLeftX") != nil
            ? CGFloat(defaults.double(forKey: "anchorLeftX")) : savedRight - size.width
        let raw = NSRect(x: savedX, y: savedTop - size.height, width: size.width, height: size.height)
        let screen = resolveScreen(for: raw)?.visibleFrame ?? visible
        anchorSide = resolveHorizontalAnchorEdge(frame: raw, visible: screen)
        return computeAnchoredFrame(current: raw, size: size, visible: screen, edge: anchorSide, snapToEdge: mode == "mini")
    }

    private func clampFrameToVisibleScreen(_ rect: NSRect) -> NSRect {
        let targetScreen = resolveScreen(for: rect)
        guard let visible = targetScreen?.visibleFrame else { return rect }
        return clampFrameToVisibleRect(rect, visible: visible)
    }

    func prepareFloatingPanel() -> FloatingPanel {
        restorePreferences()
        setupBridgeCallbacks()
        let frame = initialPanelFrame()
        let style: NSWindow.StyleMask = [.nonactivatingPanel, .borderless, .resizable]

        panel = FloatingPanel(contentRect: frame, styleMask: style, backing: .buffered, defer: false)
        panel.onHeaderDrag = { [weak self] frame, delta, finished in
            self?.handleHeaderDrag(start: frame, delta: delta, finished: finished)
        }
        panel.onMouseDown = { [weak self] in self?.bringHostForward() }
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = false
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = mode != "dock-left"
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.level = mode != "dock-left" && pinned ? .floating : .normal
        setSizeLimits(for: frame)
        panel.title = "Bot 指挥台"

        let container = NSView(frame: NSRect(origin: .zero, size: frame.size))
        container.autoresizingMask = [.width, .height]
        container.wantsLayer = true
        container.layer?.cornerRadius = mode == "dock-left" ? 0 : mode == "mini" ? 18 : 14
        container.layer?.masksToBounds = true
        panel.contentView = container

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "bcc")

        let webRoot = resolveWebResourcesURL()
        let schemeHandler = LocalWebSchemeHandler(webRoot: webRoot)
        config.setURLSchemeHandler(schemeHandler, forURLScheme: "bcc-app")

        webView = WKWebView(frame: container.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.underPageBackgroundColor = .clear
        container.addSubview(webView)
        pointerWatch.attach(to: webView)
        pointerWatch.onMove = { [weak self] point in
            self?.sendToWeb(point.map { ["type": "pointer", "x": Double($0.x), "y": Double($0.y)] } ?? ["type": "pointer"])
        }
        panel.delegate = self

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

    // MARK: - Window geometry

    private func setSizeLimits(for frame: NSRect) {
        switch mode {
        case "mini":
            panel.minSize = frame.size
            panel.maxSize = frame.size
        case "dock-left":
            let widthLimit = wingWidthLimit
            panel.minSize = peekingNative ? frame.size : NSSize(width: min(frame.width, kMinDockWidth), height: frame.height)
            panel.maxSize = peekingNative ? frame.size : NSSize(width: widthLimit, height: frame.height)
        default:
            panel.minSize = NSSize(width: kMinFloatWidth, height: kMinFloatHeight)
            panel.maxSize = NSSize(width: kMaxFloatWidth, height: maxFloatHeight(for: resolveScreen(for: frame)))
        }
    }

    private func applyFrame(_ target: NSRect, animated: Bool) {
        guard !suppressFrameSave else { return }
        suppressFrameSave = true
        defer { suppressFrameSave = false }
        // Unlock the old shape before moving, then constrain the final frame. Changing
        // styleMask here can cause AppKit to replace or hide the underlying window.
        panel.minSize = .zero
        panel.maxSize = NSSize(width: max(kMaxFloatWidth, target.width),
                               height: max(panel.frame.height, target.height))
        leaveDrawer()
        panel.hasShadow = mode != "dock-left"
        let wing = mode == "dock-left" && sideBySide
        panel.contentView?.layer?.maskedCorners = wing ? [.layerMinXMinYCorner, .layerMinXMaxYCorner] :
            [.layerMinXMinYCorner, .layerMinXMaxYCorner, .layerMaxXMinYCorner, .layerMaxXMaxYCorner]
        panel.contentView?.layer?.cornerRadius = peekingNative ? 16 : wing ? kWingCornerRadius :
            mode == "dock-left" ? 0 : mode == "mini" && !isSearchExpandedFromMini ? 18 : 14
        if panel.frame != target {
            panel.setFrame(target, display: true, animate: animated)
        }
        setSizeLimits(for: target)
        if panel.hasShadow { panel.invalidateShadow() }
    }

    private func showFreePanel() {
        guard mode != "dock-left" else { return }
        panel.level = pinned ? .floating : .normal
        if NSApp.activationPolicy() != .prohibited { panel.orderFrontRegardless() }
    }

    private func applyModeGeometry(animated: Bool = true, source: NSRect? = nil) {
        if mode == "dock-left" {
            startDockTracking()
            syncDock(forceOrder: true, forceGeometry: true)
        } else {
            let oldFrame = source ?? panel.frame
            let visible = resolveScreen(for: oldFrame)?.visibleFrame ?? oldFrame
            let strip = mode == "mini" && !isSearchExpandedFromMini
            let size = strip ? NSSize(width: kMiniWidth, height: miniHeight)
                : isSearchExpandedFromMini ? NSSize(width: kMiniSearchWidth, height: kMiniSearchHeight) : savedFloatSize
            let target = computeAnchoredFrame(current: oldFrame, size: size, visible: visible,
                                              edge: anchorSide, snapToEdge: strip)
            applyFrame(target, animated: animated)
            persistWindowAnchor(panel.frame)
            showFreePanel()
        }
        syncMenuStates()
    }

    private func refreshScreenBounds() {
        guard panel != nil, !suppressFrameSave, !draggingHeader else { return }
        if mode == "dock-left" {
            syncDock(forceOrder: true)
        } else if mode == "mini" {
            applyModeGeometry(animated: false)
        } else {
            let clamped = clampFrameToVisibleScreen(panel.frame)
            applyFrame(clamped, animated: false)
            persistWindowAnchor(clamped)
            showFreePanel()
        }
        syncMenuStates()
    }

    func toggleFullHeight(animated: Bool = true) {
        guard panel != nil, mode != "dock-left" else { return }
        if mode == "mini" { setMode("float", animated: false) }
        guard let visible = resolveScreen(for: panel.frame)?.visibleFrame else { return }
        let result = computeToggledFullHeightFrame(current: panel.frame, visible: visible, preFullHeight: preFullHeight)
        preFullHeight = result.nextPreFullHeight
        applyFrame(result.frame, animated: animated)
        persistWindowAnchor(panel.frame)
        persistPreferences()
        showFreePanel()
        syncMenuStates()
    }

    func handleHeaderDrag(start: NSRect, delta: NSPoint, finished: Bool) {
        guard !peekingNative, !isSearchExpandedFromMini else { return }
        draggingHeader = !finished
        defer { if finished { detachedDuringDrag = false } }
        let x = start.minX + delta.x
        let top = start.maxY + delta.y
        if mode == "dock-left" {
            guard abs(delta.x) > kDockDetachDistance else { return }
            detachedDuringDrag = true
            let target = NSRect(x: x, y: top - savedFloatSize.height,
                                width: savedFloatSize.width, height: savedFloatSize.height)
            setMode("float", animated: false, source: target)
            sendToWeb(["type": "toast", "message": "已切回自由小窗"])
        } else {
            let height = detachedDuringDrag ? panel.frame.height : start.height
            panel.setFrameOrigin(NSPoint(x: x, y: top - height))
        }
        if finished {
            persistWindowAnchor(panel.frame)
            refreshScreenBounds()
        }
    }

    func windowDidMove(_ notification: Notification) {
        guard !suppressFrameSave, !draggingHeader else { return }
        if mode == "dock-left" {
            if !panel.inLiveResize { syncDock() }
        } else {
            persistWindowAnchor(panel.frame)
        }
    }

    func windowWillStartLiveResize(_ notification: Notification) {
        guard mode == "dock-left", sideBySide, !drawerActive, !peekingNative, effectiveAxTrusted else { return }
        liveWingLeft = panel.frame.minX
        lastResizeWrite = 0
    }

    func windowDidResize(_ notification: Notification) {
        guard !suppressFrameSave else { return }
        if mode == "dock-left" {
            // Only an actual edge drag changes the saved preference. A narrow Orca or
            // a screen clamp must not destroy the user's width on the next move.
            if panel.inLiveResize { resizeDock(to: panel.frame.width) }
            return
        }
        persistWindowAnchor(panel.frame)
        syncMenuStates()
    }

    func resizeDock(to width: CGFloat) {
        guard mode == "dock-left", !drawerActive, !peekingNative else { return }
        dockWidth = max(kMinDockWidth, min(wingWidthLimit, width))
        defaults.set(Double(dockWidth), forKey: "dockWidth")
        // Only the wing's own divider is allowed to drive the seam during
        // a mouse-down. A drag on Orca itself is handled after mouse-up.
        let now = ProcessInfo.processInfo.systemUptime
        if liveWingLeft != nil && now - lastResizeWrite < 1.0 / 60 { return }
        lastResizeWrite = now
        if let target = visibleOrcaWindow(), target.windowNumber == dockTarget?.windowNumber,
           target.pid == dockTarget?.pid {
            alignDock(to: target, resizingFrom: liveWingLeft)
        }
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        if let left = liveWingLeft, mode == "dock-left", let window = visibleOrcaWindow(),
           window.windowNumber == dockTarget?.windowNumber, window.pid == dockTarget?.pid {
            alignDock(to: window, resizingFrom: left)
        }
        liveWingLeft = nil
        refreshScreenBounds()
    }

    func windowDidChangeScreen(_ notification: Notification) {
        refreshScreenBounds()
    }

    func applicationDidChangeScreenParameters(_ notification: Notification) {
        refreshScreenBounds()
    }

    // MARK: - Orca window tracking

    private func visibleOrcaWindow() -> OrcaWindow? {
        if let windowProvider { return windowProvider() }
        guard let app = resolveRunningOrcaApp(), !app.isHidden, !app.isTerminated,
              let height = NSScreen.screens.first?.frame.height,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                    kCGNullWindowID) as? [[String: Any]] else { return nil }
        let host = largestOrcaWindow(in: list, pid: app.processIdentifier, primaryScreenHeight: height)
        hostCoversWing = host.map { isWindow(panel.windowNumber, below: $0.windowNumber, in: list) } ?? false
        return host
    }

    private func restackWing() {
        guard windowProvider == nil, mode == "dock-left", sideBySide, !drawerActive, panel.isVisible, let window = dockTarget,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
              isWindow(panel.windowNumber, below: window.windowNumber, in: list) else { return }
        orderWing(window, foreground: dockIsForeground)
    }

    private func startDockTracking() {
        guard dockTimer == nil else { return }
        nextTrustCheck = 0
        nextBridgeCheck = 0
        lastBlockedTarget = nil
        afterSidebarChange = nil
        restoreAfterShift = false
        let center = NSWorkspace.shared.notificationCenter
        NotificationCenter.default.addObserver(self, selector: #selector(appActivated(_:)),
            name: NSApplication.didBecomeActiveNotification, object: NSApp)
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification,
                     NSWorkspace.didUnhideApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification,
                     NSWorkspace.didTerminateApplicationNotification] {
            center.addObserver(self, selector: #selector(workspaceChanged(_:)), name: name, object: nil)
        }
        let timer = Timer(timeInterval: 0.15, repeats: true) { [weak self] _ in self?.syncDock() }
        timer.tolerance = 0.02
        RunLoop.main.add(timer, forMode: .common)
        dockTimer = timer
        // Mouse events need no permission. They start frame-rate tracking for a
        // drag of Orca at once, also when only the host has the AX grant.
        mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp]) {
            [weak self] event in self?.hostMouse(event.type)
        }
        // On its own Space like a normal window, so it travels with Orca when the
        // desktop changes. The drawer also has to appear over a full-screen Space.
        updateSpaces()
    }

    private func updateSpaces() {
        panel.collectionBehavior = mode == "dock-left" && !drawerActive
            ? [.managed, .fullScreenAuxiliary, .ignoresCycle] : [.canJoinAllSpaces, .fullScreenAuxiliary]
    }

    private func hostMouse(_ type: NSEvent.EventType) {
        if type == .leftMouseDown {
            if drawerActive, drawerOpen, !drawerPinned, !menuOpen, !panel.frame.contains(pointer()) {
                setDrawer(open: false, animated: true)
            }
            // The window server raises Orca at some point during this click.
            for delay in [0.0, 0.03, 0.08] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.restackWing() }
            }
            return
        }
        guard mode == "dock-left", !drawerActive, dockIsForeground else { return }
        trackClosely()
    }

    // Follow at up to 60 Hz while Orca is moving and briefly afterwards. One
    // small query for this window, instead of the whole list on every frame.
    private func trackClosely(for duration: TimeInterval = 0.3) {
        trackUntil = max(trackUntil, ProcessInfo.processInfo.systemUptime + duration)
        scheduleAXFrame()
    }

    private func hostHasMoved() -> Bool {
        guard windowProvider == nil, let target = dockTarget else { return true }
        let ids = [CGWindowID(target.windowNumber)] as CFArray
        var pointers = (ids as! [NSNumber]).map { UnsafeRawPointer(bitPattern: UInt($0.uint32Value)) }
        guard let array = CFArrayCreate(nil, &pointers, pointers.count, nil),
              let info = CGWindowListCreateDescriptionFromArray(array) as? [[String: Any]], let row = info.first,
              let bounds = row[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds) else { return true }
        return rect != quartzFrame(target.cocoaRect)
    }

    private func stopDockTracking() {
        pendingDockFocus?.cancel()
        pendingDockFocus = nil
        dockTimer?.invalidate()
        dockTimer = nil
        if let monitor = mouseMonitor { NSEvent.removeMonitor(monitor) }
        mouseMonitor = nil
        seamBacking?.hide()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        NotificationCenter.default.removeObserver(self, name: NSApplication.didBecomeActiveNotification, object: NSApp)
        pendingPermissionAction = nil
        trustQuery += 1
        checkingBridge = false
        detachAXObserver()
        dockTarget = nil
        dockFrontmostPID = nil
        nextAXCheck = 0
        sideBySide = false
        needsSpaceOnLeft = false
        liveWingLeft = nil
        pendingDividerLeft = nil
        fullScreenProbe = nil
        trackUntil = 0
        hostMotion = HostMotion()
    }

    @objc private func workspaceChanged(_ notification: Notification) {
        guard mode == "dock-left" else { return }
        // Another app or Space can start to move Orca off the stage right now.
        if !drawerActive { trackClosely(for: 0.9) }
        if notification.name == NSWorkspace.didTerminateApplicationNotification,
           let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
           app.processIdentifier == cachedOrcaApp?.processIdentifier {
            cachedOrcaApp = nil
            detachAXObserver()
        }
        if notification.name == NSWorkspace.didActivateApplicationNotification && dockIsForeground {
            // First put the shell back together, then spend time on checks.
            if sideBySide, !drawerActive, panel.isVisible, let window = dockTarget { orderWing(window, foreground: true) }
            recheckWing()
        } else { syncDock(forceOrder: true) }
    }

    @objc private func appActivated(_ note: Notification) { recheckWing() }

    private func recheckWing() {
        guard mode == "dock-left", !terminating else { return }
        nextTrustCheck = 0
        nextBridgeCheck = 0
        lastBlockedTarget = nil
        syncDock(forceOrder: true)
        sendWingLayout()
    }

    private func updateTrust(local: Bool, host: Bool) {
        guard local != localAxTrusted || host != bridgeAxTrusted else { return }
        localAxTrusted = local
        bridgeAxTrusted = host
        if !local { detachAXObserver() }
        lastBlockedTarget = nil
        axWriteCooldown = 0
        syncMenuStates()
        sendWingLayout()
    }

    private func refreshAXTrust() {
        let now = ProcessInfo.processInfo.systemUptime
        if now >= nextTrustCheck {
            nextTrustCheck = now + (windowProvider != nil ? 0.15 : 0.65)
            updateTrust(local: accessibility.trusted(), host: bridgeAxTrusted)
        }
        guard let transport = wingTransport, commandBridgeReady, let pid = hostOrcaPid else {
            completePermissionAction()
            return
        }
        guard !checkingBridge, now >= nextBridgeCheck else { return }
        nextBridgeCheck = now + (windowProvider != nil ? 0.15 : (!effectiveAxTrusted || needsSpaceOnLeft ? 0.85 : 5))
        checkingBridge = true
        trustQuery += 1
        let epoch = trustQuery
        transport.check { [weak self] reply in
            guard let self, self.trustQuery == epoch, self.hostOrcaPid == pid else { return }
            self.checkingBridge = false
            let trusted = reply?.ok == true && reply?.hostOrcaPid == pid && reply?.bridgeAxTrusted == true
            let changed = trusted != self.bridgeAxTrusted
            self.updateTrust(local: self.localAxTrusted, host: trusted)
            if changed || self.pendingPermissionAction != nil {
                DispatchQueue.main.async {
                    self.syncDock()
                    self.completePermissionAction()
                }
            }
        }
    }

    // The two windows are one shell, so a click on either brings both forward.
    private func bringHostForward() {
        guard mode == "dock-left", windowProvider == nil,
              NSWorkspace.shared.frontmostApplication?.processIdentifier != cachedOrcaApp?.processIdentifier,
              !NSApp.isActive else { return }
        activateOrcaApp()
    }

    private func requestWingPermission(restart: Bool = false) {
        guard windowProvider == nil, mode == "dock-left", needsSpaceOnLeft else { return }
        pendingPermissionAction = restart ? "restart" : "settings"
        recheckWing()
    }

    private func completePermissionAction() {
        guard let action = pendingPermissionAction else { return }
        pendingPermissionAction = nil
        guard mode == "dock-left", needsSpaceOnLeft, !effectiveAxTrusted,
              !accessibility.trusted(), !terminating else { return }
        if action == "restart" {
            guard requestedPermission else { return }
            // Reopen exactly this bundle. The new process waits for the old
            // GUI to quit before it creates an NSApplication or a panel.
            let reopen = Process()
            reopen.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            reopen.arguments = ["-n", "-a", Bundle.main.bundlePath, "--args", "--relaunch-after",
                                String(getpid()), "--mode", "dock-left"]
            do {
                try reopen.run()
                quitApp()
            } catch { sendToWeb(["type": "toast", "message": "重启失败，请从 Orca 底栏重新唤起小窗"]) }
            return
        }
        // Only an explicit click on our local permission UI may prompt, and
        // only after both engines have been checked again.
        if !requestedPermission {
            requestedPermission = true
            defaults.set(true, forKey: "wingPermissionRequested")
            let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
        }
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        nextTrustCheck = 0
        sendWingLayout()
    }

    private func screenNumber(_ screen: NSScreen) -> UInt32 {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    }

    private func quartzFrame(_ rect: NSRect) -> CGRect {
        cocoaRectToCGRect(rect, primaryScreenHeight: NSScreen.screens.first?.frame.height ?? 0)
    }

    // Both paths implement the same ordered AX transaction and share one
    // in-flight lock. A network error never replays a possibly completed move.
    private func performAdjustment(_ action: OrcaAXWindow.Adjustment, ax: OrcaAXWindow?, window: OrcaWindow,
                                   to target: CGRect, divider: Bool = false, completion: @escaping (Bool) -> Void) {
        writingAX = true
        let read: () -> CGRect? = { [weak self] in
            guard let self, let actual = self.visibleOrcaWindow(), actual.pid == window.pid,
                  actual.windowNumber == window.windowNumber else { return nil }
            return self.quartzFrame(actual.cocoaRect)
        }
        let finish: (Bool) -> Void = { [weak self] ok in
            guard let self else { return }
            self.writingAX = false
            self.axWriteCooldown = ProcessInfo.processInfo.systemUptime + 0.25
            completion(ok)
            DispatchQueue.main.async {
                if self.restoreAfterShift {
                    self.restoreAfterShift = false
                    self.restoreShiftedOrcaWindowIfNeeded()
                } else if let left = self.pendingDividerLeft, self.mode == "dock-left", !self.terminating,
                          let current = self.visibleOrcaWindow(), current.pid == window.pid,
                          current.windowNumber == window.windowNumber {
                    self.pendingDividerLeft = nil
                    self.alignDock(to: current, resizingFrom: left)
                } else { self.syncDock() }
                self.finishQuit()
            }
        }
        if let ax {
            ax.adjust(action, to: target, read: read, canWrite: { [weak self] in
                guard let self else { return false }
                return !self.accessibility.mouseDown() || (divider && self.panel.inLiveResize)
            }, completion: finish)
            return
        }
        guard let transport = wingTransport, bridgeAxTrusted, hostOrcaPid == window.pid else {
            finish(false)
            return
        }
        let op = WingRequest(action: action, windowNumber: window.windowNumber,
                             expected: WingFrame(quartzFrame(window.cocoaRect)), target: WingFrame(target),
                             divider: divider)
        transport.write(op) { [weak self] result in
            guard let self else { return }
            let confirmed = result?.hostOrcaPid == window.pid && result?.windowNumber == window.windowNumber &&
                result?.ok == true && result?.bridgeAxTrusted == true
            let current = read()
            let reached = current.map { abs($0.minX - target.minX) < 0.5 && abs($0.width - target.width) < 0.5 } ?? false
            if !confirmed { self.nextBridgeCheck = 0 }
            // The socket may be retired just after the final write. CG is
            // authoritative, but only for this exact PID and window number.
            finish(reached && (confirmed || result == nil))
        }
    }

    private func shiftIfNeeded(_ window: OrcaWindow, screen: NSScreen, resizingFrom left: CGFloat?) -> OrcaWindow {
        let now = ProcessInfo.processInfo.systemUptime
        let current = quartzFrame(window.cocoaRect)
        let display = screenNumber(screen)
        let divider = left != nil
        // A divider resize comes from this panel's delegate. Regular tracking must
        // never fight a mouse drag, including the one that moved Orca to a new screen.
        if writingAX {
            if divider { pendingDividerLeft = left }
            return window
        }
        guard divider || (!accessibility.mouseDown() && now >= axWriteCooldown) else { return window }
        if let record = shiftRecord,
           !record.matches(pid: window.pid, number: window.windowNumber, screen: display, frame: current) {
            // A deliberate move cancels ownership of the old position.
            shiftRecord = nil
        }
        guard effectiveAxTrusted else { return window }
        let layout = computeSideBySideLayout(orcaRect: window.cocoaRect, dockWidth: dockWidth,
                                             visibleRect: screen.visibleFrame, canShift: true, resizingFrom: left)
        guard let proposed = layout.targetOrcaFrame else { lastBlockedTarget = nil; return window }
        guard lastBlockedTarget != proposed || divider || now >= axWriteCooldown + 2 else { return window }
        let ax = localAxTrusted ? accessibility.window(window.pid, current) : nil
        guard ax?.isFullScreen != true,
              ax != nil || (bridgeAxTrusted && hostOrcaPid == window.pid) else {
            if !divider { axWriteCooldown = now + 1 }
            return window
        }
        let target = quartzFrame(proposed)
        let previous = shiftRecord
        var record = previous ?? OrcaShiftRecord(orcaPid: window.pid, windowNumber: window.windowNumber,
            screenNumber: display, originalCGX: current.minX, originalCGWidth: current.width,
            dockedSeamCGX: target.minX)
        record.dockedSeamCGX = target.minX
        shiftRecord = record
        performAdjustment(.shift, ax: ax, window: window, to: target, divider: divider) { [weak self] written in
            guard let self else { return }
            self.lastBlockedTarget = written ? nil : proposed
            if !written, let updated = self.visibleOrcaWindow(), updated.pid == window.pid,
               updated.windowNumber == window.windowNumber,
               abs(updated.cocoaRect.minX - window.cocoaRect.minX) <= 1 {
                // Position failed after the first shrink. Roll back just that write.
                if let ax, abs(updated.cocoaRect.width - proposed.width) <= 1 && !self.accessibility.mouseDown() {
                    _ = ax.setSize(CGSize(width: min(current.width, screen.visibleFrame.maxX - current.minX),
                                          height: current.height))
                }
                self.shiftRecord = previous
            }
        }
        guard let updated = visibleOrcaWindow(), updated.pid == window.pid,
              updated.windowNumber == window.windowNumber else { return window }
        return updated
    }

    private func alignDock(to source: OrcaWindow, force: Bool = false, resizingFrom left: CGFloat? = nil) {
        guard let screen = resolveScreen(for: source.cocoaRect) else { return }
        let window = shiftIfNeeded(source, screen: screen, resizingFrom: left)
        dockTarget = window
        let rect = window.cocoaRect
        let visible = screen.visibleFrame
        // During an asynchronous divider move, draw up to the *observed* seam.
        // Using the requested width here can briefly redisplay the overlay (and
        // cover the status popover) before Orca finishes moving out of the way.
        let gap = rect.minX - visible.minX
        let settling = writingAX || accessibility.mouseDown() ||
            ProcessInfo.processInfo.systemUptime < axWriteCooldown
        if sideBySide, effectiveAxTrusted, left == nil, liveWingLeft == nil, settling, gap < min(dockWidth, kMinDockWidth) - 2 {
            let attached = attachedWingFrame(orcaRect: rect, width: dockWidth)
            if panel.frame != attached { applyFrame(attached, animated: false) }
            seamBacking?.update(orcaRect: rect, theme: effectiveTheme())
            return
        }
        let visibleWidth = writingAX && sideBySide ? min(dockWidth, gap) : dockWidth
        let layout = computeSideBySideLayout(orcaRect: rect, dockWidth: visibleWidth,
                                             visibleRect: visible, canShift: false)
        let changed = sideBySide != !layout.needsSpaceOnLeft || needsSpaceOnLeft != layout.needsSpaceOnLeft
        sideBySide = !layout.needsSpaceOnLeft
        needsSpaceOnLeft = layout.needsSpaceOnLeft
        let returnFromPeek = peekingNative && (sideBySide || effectiveAxTrusted)
        if returnFromPeek { peekingNative = false }
        var limit = maximumWingWidth(visible)
        if !sideBySide { limit = min(limit, rect.width * 0.45) }
        else if !effectiveAxTrusted { limit = min(limit, rect.minX - visible.minX) }
        else {
            let origin = left ?? layout.wingFrame.minX
            limit = min(limit, max(layout.wingFrame.width, visible.maxX - origin - kMinimumOrcaWidth))
        }
        let limitChanged = limit != wingWidthLimit
        wingWidthLimit = limit
        let target = peekingNative ? computePeekPillFrame(orcaRect: rect, visibleRect: visible) : layout.wingFrame
        if force || changed || returnFromPeek || framesDiffer(panel.frame, target) ||
            (sideBySide && panel.frame != target) {
            applyFrame(target, animated: false)
        } else if limitChanged { setSizeLimits(for: target) }
        if sideBySide { seamBacking?.update(orcaRect: rect, theme: effectiveTheme()) }
        if changed || returnFromPeek {
            syncMenuStates()
            if returnFromPeek { sendWindowConfig() } else { sendWingLayout() }
        }
        if sideBySide && left == nil { collapseSidebarIfNeeded(window) }
    }

    private func restoreShiftedOrcaWindowIfNeeded() {
        guard let record = shiftRecord else { return }
        if writingAX { restoreAfterShift = true; return }
        if !terminating && accessibility.mouseDown() {
            // Detachment can happen before the user releases the title bar.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
                guard let self, self.mode != "dock-left", self.shiftRecord == record else { return }
                self.restoreShiftedOrcaWindowIfNeeded()
            }
            return
        }
        guard !accessibility.mouseDown(),
              let window = visibleOrcaWindow(), let screen = resolveScreen(for: window.cocoaRect) else {
            shiftRecord = nil
            return
        }
        let current = quartzFrame(window.cocoaRect)
        let ax = accessibility.trusted() ? accessibility.window(window.pid, current) : nil
        guard var frame = record.restoredFrame(current: current, pid: window.pid, number: window.windowNumber,
                                                screen: screenNumber(screen)), ax?.isFullScreen != true,
              ax != nil || (bridgeAxTrusted && hostOrcaPid == window.pid) else {
            shiftRecord = nil
            return
        }
        // A previously oversized host (e.g. 1940pt on a 1920pt monitor)
        // cannot safely be expanded beyond the display's usable right edge.
        frame.origin.x = max(screen.visibleFrame.minX, frame.minX)
        frame.size.width = min(frame.width, screen.visibleFrame.maxX - frame.minX)
        guard frame.width >= kMinimumOrcaWidth else { shiftRecord = nil; return }
        performAdjustment(.restore, ax: ax, window: window, to: frame) { [weak self] ok in
            self?.shiftRecord = nil
            if !ok { self?.sendToWeb(["type": "toast", "message": "未能恢复 Orca 窗宽，请手动调整"]) }
        }
    }

    private func inspectSidebar(_ window: OrcaWindow, completion: @escaping (NativeSidebarState) -> Void) {
        if accessibility.trusted(), let ax = accessibility.window(window.pid, quartzFrame(window.cocoaRect)) {
            completion(ax.isFullScreen ? .unknown : ax.readSidebar())
            return
        }
        guard let transport = wingTransport, bridgeAxTrusted, hostOrcaPid == window.pid else {
            completion(.unknown)
            return
        }
        transport.read { [weak self] result in
            guard let self, let result, result.ok, result.hostOrcaPid == window.pid,
                  result.bridgeAxTrusted, result.windowNumber == window.windowNumber,
                  result.fullScreen == false, let observed = result.frame,
                  let live = self.visibleOrcaWindow(), live.windowNumber == window.windowNumber, live.pid == window.pid,
                  !framesDiffer(self.quartzFrame(live.cocoaRect), observed.rect) else {
                completion(.unknown)
                return
            }
            completion(result.sidebar ?? .unknown)
        }
    }

    private func finishSidebarAction() {
        sidebarPending = false
        let after = afterSidebarChange
        afterSidebarChange = nil
        after?()
    }

    private func collapseSidebarIfNeeded(_ window: OrcaWindow) {
        guard effectiveAxTrusted, commandBridgeReady, !writingAX, !sidebarPending, !terminating,
              !accessibility.mouseDown(), (dockIsForeground || windowProvider != nil),
              sidebarSession?.matches(window) != true,
              ProcessInfo.processInfo.systemUptime >= axWriteCooldown else { return }
        // Record the decision before asynchronous inspection. Unknown AX state,
        // reconnects and ambiguous transport failures must never toggle twice.
        sidebarSession = SidebarSession(pid: window.pid, number: window.windowNumber)
        sidebarPending = true
        inspectSidebar(window) { [weak self] state in
            guard let self else { return }
            guard state == .expanded, self.mode == "dock-left", !self.terminating, self.sideBySide,
                  self.commandBridgeReady, !self.accessibility.mouseDown(), self.sidebarSession?.matches(window) == true,
                  self.dockIsForeground || self.windowProvider != nil else { self.finishSidebarAction(); return }
            self.runCommand(.sidebar) { [weak self] result in
                guard let self else { return }
                if result == .success && self.sidebarSession?.matches(window) == true {
                    self.sidebarSession?.didAutoCollapseNativeSidebar = true
                }
                self.finishSidebarAction()
            }
        }
    }

    private func finishDockSession() {
        if sidebarPending {
            afterSidebarChange = { [weak self] in self?.finishDockSession() }
            return
        }
        let session = sidebarSession
        sidebarSession = nil
        let finish: () -> Void = { [weak self] in
            guard let self else { return }
            self.finishSidebarAction()
            self.restoreShiftedOrcaWindowIfNeeded()
            DispatchQueue.main.async { self.finishQuit() }
        }
        guard let session, session.didAutoCollapseNativeSidebar, commandBridgeReady,
              let window = visibleOrcaWindow(), session.matches(window) else { finish(); return }
        sidebarPending = true
        // Inspect before resizing: the navigation rail moves with the host.
        inspectSidebar(window) { [weak self] state in
            guard let self else { return }
            guard state == .collapsed, self.commandBridgeReady else { finish(); return }
            self.runCommand(.sidebar) { _ in finish() }
        }
    }

    private var wingConfig: [String: Any] {
        ["axTrusted": effectiveAxTrusted, "localAxTrusted": localAxTrusted,
         "bridgeAxTrusted": bridgeAxTrusted, "effectiveAxTrusted": effectiveAxTrusted,
         "permissionAttempted": requestedPermission, "needsSpaceOnLeft": needsSpaceOnLeft,
         "sideBySide": sideBySide, "drawer": drawerActive, "drawerPinned": drawerPinned]
    }

    private func sendWingLayout() {
        sendToWeb(wingConfig.merging(["type": "wingLayout"]) { _, new in new })
    }

    private var dockIsForeground: Bool {
        guard let front = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return false }
        return front == cachedOrcaApp?.processIdentifier || front == ProcessInfo.processInfo.processIdentifier
    }

    private func syncDock(forceOrder: Bool = false, forceGeometry: Bool = false) {
        guard mode == "dock-left", !suppressFrameSave, !terminating, !panel.inLiveResize else { return }
        refreshAXTrust()
        guard let window = visibleOrcaWindow() else {
            dockTarget = nil
            dockFrontmostPID = nil
            hostMotion.hostHidden()
            hideDock()
            return
        }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let old = dockTarget
        dockTarget = window
        // The reopen succeeded. A later hide or Space change is a new user action,
        // so the delayed fallback must no longer be able to force a free window.
        pendingDockFocus?.cancel()
        pendingDockFocus = nil
        if localAxTrusted, windowProvider == nil, let app = cachedOrcaApp { observeAXIfTrusted(pid: app.processIdentifier) }
        guard let screen = resolveScreen(for: window.cocoaRect) else { return }
        let fullScreen = isFullScreen(window, on: screen)
        if resolveDockPresentation(layoutPref, screen: screen.frame, visible: screen.visibleFrame,
                                   fullScreen: fullScreen) == .drawer {
            syncDrawer(window, screen: screen, fullScreen: fullScreen, forceOrder: forceOrder)
            return
        }
        let leftDrawer = drawerActive
        if leftDrawer { leaveDrawer() }
        if writingAX && !sideBySide {
            hideDock()
            return
        }
        let resting = hostMotion.dock(window.cocoaRect, foreground: dockIsForeground,
            userDriven: accessibility.mouseDown() || writingAX || pendingDividerLeft != nil ||
                ProcessInfo.processInfo.systemUptime < axWriteCooldown, now: ProcessInfo.processInfo.systemUptime)
        guard let resting else { trackClosely(); hideDock(); return }
        if hostMotion.animating {
            trackClosely()
            if sideBySide, !leftDrawer {
                let frame = attachedWingFrame(orcaRect: resting, width: dockWidth)
                if panel.frame != frame { applyFrame(frame, animated: false) }
                if !panel.isVisible || forceOrder { orderWing(window, foreground: dockIsForeground) }
                return
            }
        }
        let before = panel.frame
        alignDock(to: window, force: forceGeometry || old == nil || leftDrawer)
        if leftDrawer {
            sendWindowConfig()
            syncMenuStates()
        }
        if old?.cocoaRect != window.cocoaRect && old != nil { trackClosely() }
        if writingAX && !sideBySide {
            hideDock()
            return
        }
        guard NSApp.activationPolicy() != .prohibited else { return }
        let foreground = dockIsForeground
        // Side by side both windows share one level, so any other app covers and
        // uncovers them together. Only the overlay fallback must stay above Orca.
        let level: NSWindow.Level = foreground && !sideBySide ? .floating : .normal
        guard forceOrder || (sideBySide && hostCoversWing) || front != dockFrontmostPID || old?.windowNumber != window.windowNumber ||
                !panel.isVisible || panel.level != level || before != panel.frame else { return }
        dockFrontmostPID = front
        panel.level = level
        orderWing(window, foreground: foreground)
    }

    func orderWing(_ window: OrcaWindow, foreground: Bool) {
        guard NSApp.activationPolicy() != .prohibited else { return }
        if foreground {
            panel.orderFrontRegardless()
        } else {
            // Both windows stay below the newly activated app, even if only part of
            // Orca is covered. No activate / makeKey / orderFront in this branch.
            panel.order(.above, relativeTo: window.windowNumber)
        }
        guard sideBySide, !drawerActive else { seamBacking?.hide(); return }
        if seamBacking == nil { seamBacking = SeamBacking() }
        seamBacking?.update(orcaRect: window.cocoaRect, theme: effectiveTheme())
        seamBacking?.order(behind: window.windowNumber)
    }

    private func hideDock() {
        if drawerActive { setDrawer(open: drawerOpen && drawerPinned, animated: false) }
        seamBacking?.hide()
        if panel.isVisible { panel.orderOut(nil) }
    }

    private func isFullScreen(_ window: OrcaWindow, on screen: NSScreen) -> Bool {
        let evidence = fullScreenEvidence(window.cocoaRect, screen: screen.frame, visible: screen.visibleFrame,
                                          notch: screen.safeAreaInsets.top)
        guard evidence != .no else { fullScreenProbe = nil; return false }
        if let probe = fullScreenProbe, probe.window == window { return probe.value }
        fullScreenProbe = (window, evidence == .yes)
        if evidence == .ambiguous {
            if localAxTrusted, let ax = accessibility.window(window.pid, quartzFrame(window.cocoaRect)) {
                fullScreenProbe = (window, ax.isFullScreen)
            } else if bridgeAxTrusted, let transport = wingTransport {
                transport.read { [weak self] reply in
                    guard let self, let value = reply?.fullScreen, reply?.hostOrcaPid == window.pid,
                          self.fullScreenProbe?.window == window, self.fullScreenProbe?.value != value else { return }
                    self.fullScreenProbe = (window, value)
                    self.syncDock(forceOrder: true, forceGeometry: true)
                }
            }
        }
        return fullScreenProbe?.value ?? false
    }

    // MARK: - Left-edge drawer

    private func syncDrawer(_ window: OrcaWindow, screen: NSScreen, fullScreen: Bool, forceOrder: Bool) {
        let entering = !drawerActive
        if entering {
            // Full screen is temporary: keep the record that belongs to the wing.
            // Otherwise give Orca back the width it had before.
            pendingDividerLeft = nil
            seamBacking?.hide()
            if !fullScreen { finishDockSession() }
            sideBySide = false
            needsSpaceOnLeft = false
            peekingNative = false
            drawerActive = true
            drawerOpen = drawerPinned
            installDrawerViews()
            updateSpaces()
        }
        let frames = computeDrawerFrames(screen: screen.frame, visible: screen.visibleFrame,
                                         fullScreen: fullScreen, width: dockWidth)
        if entering || frames != drawerFrames {
            drawerFrames = frames
            placeDrawer(animated: false)
        }
        if entering { sendWindowConfig(); syncMenuStates() }
        dockFrontmostPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        guard NSApp.activationPolicy() != .prohibited else { return }
        // It lies over Orca, so it must never lie over anything else.
        if dockIsForeground || ProcessInfo.processInfo.systemUptime < drawerGrace {
            panel.level = .floating
            if forceOrder || entering || !panel.isVisible { panel.orderFrontRegardless() }
        } else { hideDock() }
    }

    private func installDrawerViews() {
        guard let container = panel.contentView else { return }
        let handle = drawerHandle ?? DrawerHandleView(frame: container.bounds)
        handle.autoresizingMask = [.width, .height]
        handle.frame = container.bounds
        handle.onEnter = { [weak self] in self?.drawerPointerEntered() }
        handle.onLeave = { [weak self] in self?.drawerDwell?.cancel() }
        handle.onPress = { [weak self] in self?.setDrawer(open: true, animated: true) }
        handle.setAccessibilityElement(true)
        handle.setAccessibilityRole(.button)
        handle.setAccessibilityLabel("展开 Bot 指挥台")
        drawerHandle = handle
        if handle.superview == nil { container.addSubview(handle) }
    }

    // Brushing past the edge does nothing. Resting there for a moment opens it.
    func drawerPointerEntered() {
        guard drawerActive, !drawerOpen, !accessibility.mouseDown() else { return }
        drawerDwell?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.drawerActive, !self.drawerOpen, !self.accessibility.mouseDown(),
                  self.panel.frame.insetBy(dx: -1, dy: -1).contains(self.pointer()) else { return }
            self.setDrawer(open: true, animated: true)
        }
        drawerDwell = work
        DispatchQueue.main.asyncAfter(deadline: .now() + kDrawerOpenDelay, execute: work)
    }

    private func setDrawer(open: Bool, animated: Bool) {
        guard drawerActive, drawerFrames != nil else { return }
        drawerDwell?.cancel()
        drawerDwell = nil
        drawerEntered = false
        drawerOutsideSince = nil
        let changed = open != drawerOpen
        drawerOpen = open
        if changed { placeDrawer(animated: animated); syncMenuStates() }
        drawerWatch?.invalidate()
        drawerWatch = nil
        guard open else { return }
        let timer = Timer(timeInterval: 0.08, repeats: true) { [weak self] _ in self?.watchDrawer() }
        RunLoop.main.add(timer, forMode: .common)
        drawerWatch = timer
    }

    private func watchDrawer() {
        guard drawerActive, drawerOpen else { return }
        if panel.frame.insetBy(dx: -8, dy: -8).contains(pointer()) {
            drawerEntered = true
            drawerOutsideSince = nil
            return
        }
        // Opened by keyboard or from the status bar, the pointer may be anywhere.
        // Wait until it has been here once. A click elsewhere closes it anyway.
        guard drawerEntered, !drawerPinned, !menuOpen, !searchOpen, !accessibility.mouseDown() else {
            drawerOutsideSince = nil
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        if let since = drawerOutsideSince {
            if now - since >= kDrawerCloseDelay { setDrawer(open: false, animated: true) }
        } else { drawerOutsideSince = now }
    }

    // The page always keeps its full width at the moving edge, so it slides as
    // one picture and is never laid out again on the way.
    private func placeDrawer(animated: Bool) {
        guard let frames = drawerFrames, let container = panel.contentView, let handle = drawerHandle else { return }
        drawerSlide += 1
        let slide = drawerSlide
        let opening = drawerOpen
        suppressFrameSave = true
        panel.minSize = .zero
        panel.maxSize = NSSize(width: 10_000, height: 10_000)
        container.layer?.maskedCorners = [.layerMaxXMinYCorner, .layerMaxXMaxYCorner]
        let closed = NSRect(x: frames.open.minX, y: frames.open.minY, width: kDrawerStripWidth, height: frames.open.height)
        let visibleWidth = animated ? min(frames.open.width, max(kDrawerStripWidth, panel.frame.width)) : frames.open.width
        panel.setFrame(NSRect(x: closed.minX, y: closed.minY, width: visibleWidth, height: closed.height), display: false)
        container.layer?.cornerRadius = kWingCornerRadius
        webView.autoresizingMask = [.minXMargin, .height]
        webView.frame = NSRect(x: container.bounds.width - frames.open.width, y: 0,
                               width: frames.open.width, height: container.bounds.height)
        webView.isHidden = false
        handle.isHidden = true
        handle.theme = effectiveTheme()
        panel.hasShadow = true
        let finish = { [weak self] in
            guard let self, self.drawerActive, self.drawerSlide == slide else { return }
            if !opening {
                self.panel.setFrame(frames.strip, display: true)
                container.layer?.cornerRadius = kDrawerStripWidth / 2
                self.webView.isHidden = true
                handle.isHidden = false
            }
            self.panel.hasShadow = opening
            self.panel.invalidateShadow()
            self.panel.minSize = self.panel.frame.size
            self.panel.maxSize = self.panel.frame.size
            self.suppressFrameSave = false
        }
        let target = opening ? frames.open : closed
        guard animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            panel.setFrame(target, display: true)
            finish()
            return
        }
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = kDrawerSlide
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().setFrame(target, display: true)
        }, completionHandler: finish)
    }

    private func leaveDrawer() {
        guard drawerActive else { return }
        drawerActive = false
        drawerOpen = false
        drawerSlide += 1
        drawerFrames = nil
        drawerDwell?.cancel()
        drawerWatch?.invalidate()
        drawerWatch = nil
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            panel.animator().setFrame(panel.frame, display: false)
        }
        suppressFrameSave = false
        drawerHandle?.removeFromSuperview()
        webView.isHidden = false
        webView.autoresizingMask = [.width, .height]
        if let container = panel.contentView { webView.frame = container.bounds }
        panel.minSize = .zero
        panel.maxSize = NSSize(width: 10_000, height: 10_000)
        updateSpaces()
    }

    private func detachAXObserver() {
        pendingAXFrame?.cancel()
        pendingAXFrame = nil
        if let observer = axObserver {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        }
        axObserver = nil
        axPID = nil
    }

    private func observeAXIfTrusted(pid: pid_t) {
        let now = ProcessInfo.processInfo.systemUptime
        guard axPID != pid || now >= nextAXCheck else { return }
        if axPID != pid { detachAXObserver(); axPID = pid }
        nextAXCheck = now + 5
        guard localAxTrusted else { return }
        guard axObserver == nil else { return }
        var observer: AXObserver?
        guard AXObserverCreate(pid, { _, _, _, context in
            guard let context else { return }
            Unmanaged<AppDelegate>.fromOpaque(context).takeUnretainedValue().scheduleAXFrame()
        }, &observer) == .success, let observer else { return }
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, 0.08)
        let context = Unmanaged.passUnretained(self).toOpaque()
        // Register on the application element to receive events from all of its
        // windows, including a replacement main window. CG still selects the largest.
        let notifications = [kAXMovedNotification, kAXResizedNotification, kAXWindowMiniaturizedNotification,
                             kAXWindowDeminiaturizedNotification, kAXMainWindowChangedNotification,
                             kAXWindowCreatedNotification]
        var subscribed = false
        for name in notifications {
            if AXObserverAddNotification(observer, application, name as CFString, context) == .success {
                subscribed = true
            }
        }
        guard subscribed else { return }
        axObserver = observer
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
    }

    private func scheduleAXFrame() {
        guard mode == "dock-left", pendingAXFrame == nil else { return }
        let wait = max(0, lastAXFrame + 1.0 / 60 - ProcessInfo.processInfo.systemUptime)
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.pendingAXFrame = nil
            let now = ProcessInfo.processInfo.systemUptime
            self.lastAXFrame = now
            // Keep the regular tick as the authority for every other change.
            let until = self.trackUntil
            if until <= now || self.hostHasMoved() { self.syncDock() }
            if now < until { self.scheduleAXFrame() }
        }
        pendingAXFrame = work
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: work)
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

    // Orca's own appearance, reported by its panel, comes before the system's.
    private func automaticTheme() -> String { hostTheme ?? currentSystemTheme() }
    private func effectiveTheme() -> String { themePref == "system" ? automaticTheme() : themePref }

    private func pushSystemTheme() {
        sendToWeb(["type": "systemTheme", "systemTheme": automaticTheme()])
        refreshNativeTheme()
    }

    private func refreshNativeTheme() {
        drawerHandle?.theme = effectiveTheme()
        if sideBySide, let window = dockTarget { seamBacking?.update(orcaRect: window.cocoaRect, theme: effectiveTheme()) }
    }

    private func acceptHostTheme(_ value: Any?) {
        guard let scheme = value as? String, ["dark", "light"].contains(scheme), scheme != hostTheme else { return }
        hostTheme = scheme
        defaults.set(scheme, forKey: "orcaColorScheme")
        pushSystemTheme()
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
        if NSApp.isHidden { NSApp.unhide(nil) }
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
            if let m = info["mode"] as? String, ["float", "mini", "dock-left"].contains(m) {
                if m == "mini" { self.collapseToMini() }
                else {
                    self.setMode(m, animated: false)
                    self.focusExpandedWindow()
                }
            }
            if let t = info["theme"] as? String, ["system", "dark", "light"].contains(t) {
                self.themePref = t
                self.persistPreferences()
                self.syncMenuStates()
                self.sendToWeb(["type": "setConfig", "themePref": t])
            }
            if let action = info["action"] as? String {
                if action == "expand" { self.expandAndFocusWindow() }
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
                if action == "toggleFullHeight" {
                    self.toggleFullHeight(animated: true)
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
            if self.mode == "dock-left" { self.syncDock(forceOrder: true) }
            else { self.showFreePanel() }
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
            guard let self else { return }
            self.latestOrcaAppPath = info.orcaAppPath
            self.hostOrcaPid = info.hostOrcaPid
            self.trustQuery += 1
            self.checkingBridge = false
            self.commandBridgeReady = true
            self.cachedOrcaApp = nil
            self.updateTrust(local: self.accessibility.trusted(),
                             host: info.hostOrcaPid != nil && info.bridgeAxTrusted == true)
            self.recheckWing()
        }

        bridge.onDisconnected = { [weak self] msg in
            if let self, self.windowProvider == nil {
                self.commandBridgeReady = false
                self.trustQuery += 1
                self.checkingBridge = false
                self.hostOrcaPid = nil
                self.updateTrust(local: self.localAxTrusted, host: false)
            }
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
            } else if eventName == "theme" {
                self.acceptHostTheme(obj["colorScheme"])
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
        acceptHostTheme(snapshot["colorScheme"])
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

    private func resolveRunningOrcaApp() -> NSRunningApplication? {
        // Once the stream is connected only its GUI ancestor may be used. An
        // app with the same bundle ID or a stale translocation path is not a substitute.
        if let pid = hostOrcaPid ?? bridge.discoveredHostPID {
            if let cached = cachedOrcaApp, !cached.isTerminated, cached.processIdentifier == pid { return cached }
            guard pid > 1, let app = NSRunningApplication(processIdentifier: pid),
                  app.bundleIdentifier == "com.stablyai.orca", !app.isTerminated,
                  app.executableURL?.lastPathComponent == "Orca" else { cachedOrcaApp = nil; return nil }
            cachedOrcaApp = app
            return app
        }
        if commandBridgeReady { return nil }
        let expectedPath = bridge.discoveredOrcaPath ?? latestOrcaAppPath
        if cachedOrcaApp == nil || cachedOrcaApp?.isTerminated == true ||
           (expectedPath != nil && cachedOrcaApp?.bundleURL?.path != expectedPath) {
            let running = NSWorkspace.shared.runningApplications
            let exact = expectedPath.flatMap { path in running.first { $0.bundleURL?.path == path } }
            let candidates = running.filter { app in
                guard app.activationPolicy == .regular, app.bundleIdentifier != kAppBundleId else { return false }
                let name = app.localizedName ?? ""
                return name == "Orca" || name.hasPrefix("Orca ") || app.bundleIdentifier == "com.stablyai.orca"
            }
            // Never move a different Orca instance while its paired worker is restarting.
            cachedOrcaApp = exact ?? (expectedPath == nil && candidates.count == 1 ? candidates.first : nil)
        }
        return cachedOrcaApp
    }

    private func activateOrcaApp() {
        guard windowProvider == nil, let orcaApp = resolveRunningOrcaApp(), !orcaApp.isTerminated else { return }
        if orcaApp.isHidden { orcaApp.unhide() }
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
            sendToWeb(wingConfig.merging([
                "type": "init",
                "mode": mode,
                "lastExpandedMode": lastExpandedMode,
                "peekingNative": peekingNative,
                "miniHeight": Double(miniHeight),
                "pinned": pinned,
                "themePref": themePref,
                "systemTheme": automaticTheme()
            ]) { _, new in new })
            // Subscribe only when JS can consume the stream's full first frame.
            avatarAssetsHash = nil
            lastSnapshotAt = nil
            bridge.startEventStream()

        case "closeWindow":
            quitApp()

        case "startDrag":
            panel.beginHeaderDrag()

        case "setPinned":
            if mode != "dock-left", let nextPinned = body["pinned"] as? Bool {
                pinned = nextPinned
                showFreePanel()
                persistPreferences()
                syncMenuStates()
            }

        case "setThemePref":
            if let nextTheme = body["themePref"] as? String, ["system", "dark", "light"].contains(nextTheme) {
                themePref = nextTheme
                refreshNativeTheme()
                persistPreferences()
                syncMenuStates()
            }

        case "layoutMenu":
            popLayoutMenu()

        case "setDrawerPinned":
            if drawerActive, let value = body["pinned"] as? Bool {
                drawerPinned = value
                drawerEntered = true
                persistPreferences()
            }

        case "setMode":
            if let nextMode = body["mode"] as? String, ["float", "mini", "dock-left"].contains(nextMode) {
                if nextMode == "mini" && drawerActive { setDrawer(open: false, animated: true); return }
                setMode(nextMode, miniHeight: body["miniHeight"] as? Double)
                if nextMode == "dock-left" { focusExpandedWindow() }
            }

        case "orcaCommand":
            guard mode == "dock-left", let value = body["action"] as? String,
                  let action = OrcaAction(rawValue: value) else { return }
            if action == .sidebar { toggleNativeSidebar() }
            else { performOrcaCommand(action) }

        case "requestWingPermission":
            guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == "bcc-app",
                  message.frameInfo.request.url?.host == "local" else { return }
            requestWingPermission()

        case "restartWing":
            guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == "bcc-app",
                  message.frameInfo.request.url?.host == "local", requestedPermission else { return }
            requestWingPermission(restart: true)

        case "recheckWing":
            recheckWing()

        case "expand":
            expandAndFocusWindow()

        case "quickSearch":
            triggerQuickSearchFromMenu()

        case "miniHeight":
            if let h = body["height"] as? Double {
                let clampedH = max(216, min(520, CGFloat(h)))
                if abs(clampedH - miniHeight) > 2 {
                    miniHeight = clampedH
                    defaults.set(Double(miniHeight), forKey: "miniHeight")
                    if mode == "mini" && !isSearchExpandedFromMini {
                        applyModeGeometry(animated: false)
                    }
                }
            }

        case "setSearchOpen":
            if let open = body["open"] as? Bool {
                searchOpen = open
                if open {
                    if peekingNative { togglePeek() }
                    if mode == "mini" {
                        isSearchExpandedFromMini = true
                        applyModeGeometry(animated: true)
                    }
                    if mode != "dock-left" || (dockIsForeground && dockTarget != nil) {
                        activateSelf()
                        panel.makeKeyAndOrderFront(nil)
                    }
                } else if isSearchExpandedFromMini {
                    isSearchExpandedFromMini = false
                    applyModeGeometry(animated: true)
                }
            }

        case "setKeysOpen":
            // Shares the search rule: a drawer waits while it is being typed at.
            guard let open = body["open"] as? Bool, mode != "mini" else { break }
            searchOpen = open
            if open, mode != "dock-left" || (dockIsForeground && dockTarget != nil) {
                activateSelf()
                panel.makeKeyAndOrderFront(nil)
            }

        case "refresh":
            if body["fullAssets"] as? Bool == true { avatarAssetsHash = nil }
            let force = (body["force"] as? Bool) ?? true
            fetchAndPushSnapshot(force: force)

        case "toggleFullHeight":
            toggleFullHeight(animated: true)

        case "copyText":
            if let text = body["text"] as? String {
                let pb = NSPasteboard.general
                pb.clearContents()
                pb.setString(text, forType: .string)
            }

        case "updatePinned":
            guard let payload = body["payload"] as? [String: Any] else { return }
            let seq = body["pinRequestSeq"] as? Int
            let query = avatarAssetsHash.map { "?avatarAssetsHash=\($0)" } ?? ""
            bridge.postJSON(path: "/pinned\(query)", body: payload) { [weak self] result in
                self?.handlePinnedResponse(result, seq: seq)
            }

        case "needSeen":
            guard let payload = body["payload"] as? [String: Any] else { return }
            bridge.postJSON(path: "/need-seen", body: payload) { [weak self] result in
                var failure: String? = "「看过」标记没有保存，请稍后重试。"
                if case .success(let data) = result,
                   let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    failure = reply["ok"] as? Bool == true ? nil : reply["message"] as? String ?? failure
                }
                if let failure = failure { self?.sendToWeb(["type": "toast", "message": failure]) }
            }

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

    private func handlePinnedResponse(_ result: Result<Data, Error>, seq: Int?) {
        var message: [String: Any]
        switch result {
        case .success(let data):
            message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                ?? ["ok": false, "message": "Orca 返回了无法解析的响应。"]
            if let snapshot = message["snapshot"] as? [String: Any], snapshot["avatarAssets"] != nil {
                avatarAssetsHash = snapshot["avatarAssetsHash"] as? String
            }
        case .failure(let err):
            message = ["ok": false, "message": err.localizedDescription]
        }
        message["type"] = "pinnedResult"
        if let seq = seq { message["pinRequestSeq"] = seq }
        sendToWeb(message)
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
        // The jump is done, so the drawer gets out of the way of the chat.
        if message["ok"] as? Bool == true, drawerOpen, !drawerPinned { setDrawer(open: false, animated: true) }
        message["type"] = "openResult"
        message["openRequestSeq"] = seq
        sendToWeb(message)
    }

    private func setMode(_ nextMode: String, miniHeight requestedHeight: Double? = nil,
                         animated: Bool = true, source: NSRect? = nil) {
        pendingDockFocus?.cancel()
        pendingDockFocus = nil
        let previous = mode
        if previous == "float" { persistWindowAnchor(panel.frame) }
        if nextMode != "dock-left" { leaveDrawer() }
        if nextMode == "mini" {
            if let h = requestedHeight { miniHeight = min(520, max(216, CGFloat(h))) }
            if !isSearchExpandedFromMini, let visible = resolveScreen(for: panel.frame)?.visibleFrame {
                anchorSide = resolveHorizontalAnchorEdge(frame: panel.frame, visible: visible)
            }
        } else {
            lastExpandedMode = nextMode
        }
        if previous == "dock-left", nextMode != previous {
            stopDockTracking()
            finishDockSession()
        }
        mode = nextMode
        if nextMode != "dock-left" { updateSpaces() }
        peekingNative = false
        searchOpen = false
        isSearchExpandedFromMini = false
        var start = source
        if mode == "float", previous == "dock-left" {
            if start == nil { start = initialPanelFrame() }
            if let start, let visible = resolveScreen(for: start)?.visibleFrame {
                anchorSide = resolveHorizontalAnchorEdge(frame: start, visible: visible)
            }
        }
        persistPreferences()
        applyModeGeometry(animated: animated && previous != "dock-left", source: start)
        sendWindowConfig()
    }

    private func sendWindowConfig() {
        sendToWeb(wingConfig.merging(["type": "setConfig", "mode": mode, "lastExpandedMode": lastExpandedMode,
                   "peekingNative": peekingNative, "miniHeight": Double(miniHeight)]) { _, new in new })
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

    @objc private func expandAndFocusWindow() {
        if panel.isMiniaturized { panel.deminiaturize(nil) }
        setMode(lastExpandedMode, animated: false)
        focusExpandedWindow()
    }

    private func focusExpandedWindow() {
        guard NSApp.activationPolicy() != .prohibited else { return }
        if mode != "dock-left" {
            activateSelf()
            panel.makeKeyAndOrderFront(nil)
            showFreePanel()
            return
        }
        // Only explicit user requests may activate Orca. Passive tracking never does.
        drawerGrace = ProcessInfo.processInfo.systemUptime + 1.2
        activateOrcaApp()
        syncDock(forceOrder: true)
        if drawerActive { setDrawer(open: true, animated: panel.isVisible) }
        if dockTarget != nil { return }
        // Activation alone does not bring a minimized Electron window out of the
        // Dock. Deliver a normal Launch Services reopen to the running app only.
        if let app = resolveRunningOrcaApp(), !app.isTerminated, let url = app.bundleURL {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            config.createsNewApplicationInstance = false
            config.promptsUserIfNeeded = false
            config.addsToRecentItems = false
            NSWorkspace.shared.openApplication(at: url, configuration: config) { [weak self] _, _ in
                DispatchQueue.main.async { self?.syncDock(forceOrder: true) }
            }
        }
        // An unhide, deminiaturization or Space change can finish after the callback.
        let retry = DispatchWorkItem { [weak self] in
            guard let self, self.mode == "dock-left", !self.peekingNative else { return }
            self.pendingDockFocus = nil
            self.syncDock(forceOrder: true)
            if self.dockTarget == nil {
                self.setMode("float", animated: false)
                self.focusExpandedWindow()
                self.sendToWeb(["type": "toast", "message": "当前桌面未找到 Orca，已切回自由小窗"])
            }
        }
        pendingDockFocus?.cancel()
        pendingDockFocus = retry
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: retry)
    }

    private func toggleVisibility() {
        if drawerActive, panel.isVisible, dockIsForeground {
            if drawerOpen { setDrawer(open: false, animated: true) }
            else { setDrawer(open: true, animated: true) }
            return
        }
        let active = mode == "dock-left" ? dockIsForeground : (NSApp.isActive || panel.isKeyWindow)
        if !panel.isVisible || panel.isMiniaturized || !panel.occlusionState.contains(.visible) ||
            mode == "mini" || peekingNative || !active {
            expandAndFocusWindow()
        } else if mode == "dock-left" && needsSpaceOnLeft && !effectiveAxTrusted {
            togglePeek()
        } else {
            collapseToMini()
        }
    }

    private func collapseToMini() {
        if drawerActive { setDrawer(open: false, animated: true); return }
        // The web view owns the item count and supplies the final height in setMode.
        if webReady { sendToWeb(["type": "collapse"]) }
        else { setMode("mini") }
    }

    @objc private func toggleDockFromMenu() {
        setMode(mode == "dock-left" ? "float" : "dock-left", animated: false)
        focusExpandedWindow()
    }

    private func togglePeek() {
        guard mode == "dock-left", peekingNative || (needsSpaceOnLeft && !effectiveAxTrusted) else { return }
        pendingDockFocus?.cancel()
        pendingDockFocus = nil
        peekingNative.toggle()
        applyModeGeometry(animated: false)
        sendWindowConfig()
    }

    @objc private func toggleNativeSidebar() {
        guard mode == "dock-left" else { return }
        if peekingNative || (needsSpaceOnLeft && !effectiveAxTrusted) { togglePeek() }
        else { performOrcaCommand(.sidebar) }
    }

    @objc private func showTasks() {
        performOrcaCommand(.tasks)
    }

    private func performOrcaCommand(_ action: OrcaAction) {
        guard mode == "dock-left", let window = dockTarget else { return }
        if action == .sidebar {
            guard !sidebarPending else { return }
            // A manual choice supersedes the automatic close/restore pair.
            sidebarSession = SidebarSession(pid: window.pid, number: window.windowNumber)
            sidebarPending = true
        }
        if windowProvider == nil { activateOrcaApp() }
        runCommand(action) { [weak self] result in
            guard let self else { return }
            if action == .sidebar { self.finishSidebarAction() }
            if case .failure(let hint) = result {
                self.sendToWeb(["type": "toast", "message": hint, "commandFailure": true])
            }
        }
    }

    @objc private func triggerQuickSearchFromMenu() {
        if peekingNative { togglePeek() }
        focusExpandedWindow()
        sendToWeb(["type": "openSearch"])
    }

    @objc private func openWallKeys() {
        if peekingNative { togglePeek() }
        if mode == "mini" { expandAndFocusWindow() } else { focusExpandedWindow() }
        sendToWeb(["type": "wallKeys"])
    }

    @objc private func toggleModeFromMenu() {
        if mode == "mini" || (drawerActive && !drawerOpen) { expandAndFocusWindow() }
        else { collapseToMini() }
    }

    @objc private func toggleFullHeightFromMenu() {
        toggleFullHeight(animated: true)
    }

    @objc private func togglePinnedFromMenu() {
        guard mode != "dock-left" else { return }
        pinned = !pinned
        showFreePanel()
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
if CommandLine.arguments.dropFirst().first == "--ax-helper" {
    WingHelper.run(Array(CommandLine.arguments.dropFirst(2)))
}
if CommandLine.arguments.count >= 3, CommandLine.arguments[1] == "--relaunch-after",
   let pid = pid_t(CommandLine.arguments[2]), pid > 1,
   let old = NSRunningApplication(processIdentifier: pid), old.bundleIdentifier == kAppBundleId,
   old.bundleURL?.standardizedFileURL == Bundle.main.bundleURL.standardizedFileURL {
    let deadline = Date(timeIntervalSinceNow: 6)
    while !old.isTerminated && Date() < deadline {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    if !old.isTerminated { exit(0) }
}
let launchOpts = parseLaunchOptions()
let existingApps = NSRunningApplication.runningApplications(withBundleIdentifier: kAppBundleId)
    .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }

// The plugin starts a new process for every cold open. Hand over to an instance
// of the same build. Ask one from older sources to quit (it gives Orca its width
// back on the way out) and take its place.
let ownDigest = floatSourceDigest(Bundle.main.bundleURL)
let outdated = existingApps.filter { app in
    let binary = app.executableURL.flatMap { try? $0.resourceValues(forKeys: [.contentModificationDateKey]) }
    return isOutdatedInstance(digest: floatSourceDigest(app.bundleURL), launched: app.launchDate,
                              installed: binary?.contentModificationDate, expected: ownDigest)
}
if !existingApps.isEmpty && outdated.count == existingApps.count {
    outdated.forEach { $0.terminate() }
    let deadline = Date(timeIntervalSinceNow: 7)
    while outdated.contains(where: { !$0.isTerminated }) && Date() < deadline {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    if outdated.contains(where: { !$0.isTerminated }) { exit(0) }
} else if !existingApps.isEmpty {
    var userInfo: [String: String] = [:]
    if launchOpts.modeOverride == "float" || launchOpts.modeOverride == nil {
        userInfo["action"] = "expand"
    } else if let m = launchOpts.modeOverride { userInfo["mode"] = m }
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
