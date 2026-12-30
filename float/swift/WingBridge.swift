import AppKit
import ApplicationServices
import Foundation

// Only these fields cross the loopback boundary. All rectangles use Quartz
// coordinates. The client never supplies a process or a custom AX attribute.
struct WingFrame: Codable, Equatable {
    let x, y, w, h: CGFloat

    init(_ rect: CGRect) {
        x = rect.minX
        y = rect.minY
        w = rect.width
        h = rect.height
    }

    var rect: CGRect { CGRect(x: x, y: y, width: w, height: h) }
}

struct WingRequest: Codable {
    let action: OrcaAXWindow.Adjustment
    let windowNumber: Int
    let expected: WingFrame
    let target: WingFrame
    let divider: Bool

    // The worker also validates the payload. Here we can additionally compare
    // against the live window, its screen and the actual display boundaries.
    func fits(number: Int, current: CGRect, visible: CGRect) -> Bool {
        let f = target.rect
        guard number == windowNumber, !framesDiffer(current, expected.rect),
              target.w >= kMinimumOrcaWidth, target.h >= 240,
              abs(target.y - current.minY) <= 1, abs(target.h - current.height) <= 1,
              f.minX >= visible.minX, f.maxX <= visible.maxX,
              abs(f.minX - current.minX) <= kMaxDockWidth + kSeamTolerance else { return false }
        if action == .restore { return !divider }
        let expectedWidth = max(kMinimumOrcaWidth, min(current.maxX, visible.maxX) - f.minX)
        return f.minX >= visible.minX + kMinDockWidth - 2 && abs(f.width - expectedWidth) <= 1
    }
}

struct WingReply: Codable {
    var ok: Bool
    var hostOrcaPid: pid_t?
    var bridgeAxTrusted: Bool
    var windowNumber: Int?
    var frame: WingFrame?
    var fullScreen: Bool?
    var sidebar: NativeSidebarState?
    var error: String?
}

// Shared by the GUI, the child process and the native window tests.
struct WingTransport {
    typealias Callback = (WingReply?) -> Void
    let check: (@escaping Callback) -> Void
    let read: (@escaping Callback) -> Void
    let write: (WingRequest, @escaping Callback) -> Void

    init(check: @escaping (@escaping Callback) -> Void,
         read: @escaping (@escaping Callback) -> Void,
         write: @escaping (WingRequest, @escaping Callback) -> Void) {
        self.check = check
        self.read = read
        self.write = write
    }

    init(client: BridgeClient) {
        func call(_ path: String, _ body: Data?, _ reply: @escaping Callback) {
            // A write is bound to this connection. Never replay it against
            // a replacement worker, even if the discovery file has changed.
            let token = client.currentBridge?.token
            client.request(path: path, body: body, mayRetry: false) { result in
                guard token != nil, client.currentBridge?.token == token,
                      case .success(let data) = result else { reply(nil); return }
                reply(try? JSONDecoder().decode(WingReply.self, from: data))
            }
        }
        check = { call("/health", nil, $0) }
        read = { call("/orca-window?sidebar=1", nil, $0) }
        write = { request, reply in
            guard let data = try? JSONEncoder().encode(request) else { reply(nil); return }
            call("/orca-window", data, reply)
        }
    }
}

// A hidden command-line mode, before NSApplication, the status item, locking,
// defaults and WebKit. No activation or permission prompt, including on failure.
enum WingHelper {
    private static func isOrcaAncestor(_ target: pid_t) -> Bool {
        var pid = getppid()
        for _ in 0..<12 {
            guard pid > 1 else { return false }
            var name = [CChar](repeating: 0, count: 4096)
            guard proc_pidpath(pid, &name, UInt32(name.count)) > 0 else { return false }
            if String(cString: name).hasSuffix(".app/Contents/MacOS/Orca") {
                // Never walk past the first Orca root to reach a different app.
                return pid == target
            }
            var meta = kinfo_proc()
            var size = MemoryLayout.size(ofValue: meta)
            var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
            guard sysctl(&mib, 4, &meta, &size, nil, 0) == 0, size > 0 else { return false }
            pid = meta.kp_eproc.e_ppid
        }
        return false
    }

    private static func currentWindow(_ pid: pid_t) -> (number: Int, rect: CGRect)? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                    kCGNullWindowID) as? [[String: Any]] else { return nil }
        let height = CGDisplayBounds(CGMainDisplayID()).height
        guard let win = largestOrcaWindow(in: list, pid: pid, primaryScreenHeight: height) else { return nil }
        return (win.windowNumber, cocoaRectToCGRect(win.cocoaRect, primaryScreenHeight: height))
    }

    private static func finish(_ response: WingReply) -> Never {
        guard let bytes = try? JSONEncoder().encode(response) else { exit(2) }
        FileHandle.standardOutput.write(bytes + Data([0x0a]))
        exit(0)
    }

    static func run(_ args: [String]) -> Never {
        let access = OrcaAccessibility()
        var response = WingReply(ok: false, bridgeAxTrusted: false)
        func fail(_ reason: String) -> Never {
            response.ok = false
            response.error = reason
            finish(response)
        }
        if args == ["check"] {
            finish(WingReply(ok: true, bridgeAxTrusted: access.trusted()))
        }
        guard args.count >= 3, args[1] == "--pid", let pid = pid_t(args[2]), isOrcaAncestor(pid) else {
            fail("not_host")
        }
        response.hostOrcaPid = pid
        response.bridgeAxTrusted = access.trusted()
        response.ok = true
        if args[0] == "check", args.count == 3 { finish(response) }
        let isWrite = args[0] == "set-frame" && args.count == 4
        let withSidebar = args[0] == "get-frame" && args.count == 4 && args[3] == "--sidebar"
        guard isWrite || withSidebar || (args[0] == "get-frame" && args.count == 3) else {
            fail("invalid_request")
        }
        guard let current = currentWindow(pid) else { fail("window_unavailable") }
        response.windowNumber = current.number
        response.frame = WingFrame(current.rect)
        if !isWrite && !withSidebar { finish(response) }
        guard response.bridgeAxTrusted else { fail("ax_unavailable") }
        guard let ax = access.window(pid, current.rect) else { fail("window_changed") }
        response.fullScreen = ax.isFullScreen
        if withSidebar {
            response.sidebar = ax.isFullScreen ? .unknown : ax.readSidebar()
            finish(response)
        }
        guard !ax.isFullScreen else { fail("full_screen") }
        let height = CGDisplayBounds(CGMainDisplayID()).height
        let displays = NSScreen.screens.map { cocoaRectToCGRect($0.visibleFrame, primaryScreenHeight: height) }
        func coverage(_ r: CGRect) -> CGFloat {
            let area = current.rect.intersection(r)
            return area.isNull ? 0 : area.width * area.height
        }
        guard args[3].utf8.count <= 1024,
              let op = try? JSONDecoder().decode(WingRequest.self, from: Data(args[3].utf8)),
              let visible = displays.max(by: { coverage($0) < coverage($1) }), coverage(visible) > 0,
              op.fits(number: current.number, current: current.rect, visible: visible) else {
            fail("invalid_frame")
        }
        func read() -> CGRect? {
            guard let win = currentWindow(pid), win.number == current.number else { return nil }
            return win.rect
        }
        func canWrite() -> Bool {
            if !access.mouseDown() { return true }
            guard op.divider, op.action == .shift, let pointer = CGEvent(source: nil)?.location else { return false }
            return abs(pointer.x - op.target.x) <= kSeamTolerance &&
                (current.rect.minY...current.rect.maxY).contains(pointer.y)
        }
        guard canWrite() else { fail("dragging") }
        ax.adjust(op.action, to: op.target.rect, read: read, canWrite: canWrite) { accepted in
            let actual = read()
            response.frame = actual.map(WingFrame.init)
            guard accepted, let frame = actual, abs(frame.minX - op.target.x) < 0.5,
                  abs(frame.width - op.target.w) < 0.5 else {
                // A failed position after a successful shrink must not strand
                // the host at reduced width. Do not move a user-dragged window.
                if op.action == .shift, let frame = actual, abs(frame.minX - current.rect.minX) < 0.5,
                   abs(frame.width - op.target.w) < 0.5, !access.mouseDown() {
                    _ = ax.setSize(CGSize(width: min(current.rect.width, visible.maxX - frame.minX),
                                          height: frame.height))
                }
                fail("adjustment_failed")
            }
            finish(response)
        }
        // AX completion follows the window manager's animation. Finish once
        // its observed CG bounds match, never run an application event loop.
        dispatchMain()
    }
}
