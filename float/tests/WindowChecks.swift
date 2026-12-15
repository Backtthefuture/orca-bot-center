import AppKit
import WebKit

// Exercise the real panel, WKScriptMessageHandler and termination path in a
// separate, invisible process. Never subscribe to the user's Orca or defaults.
func runWindowChecks() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let scenario = CommandLine.arguments[1]
    let domain = "bcc.window.test.\(UUID().uuidString)"
    let prefs = UserDefaults(suiteName: domain)!
    prefs.set("mini", forKey: "mode")
    prefs.set(false, forKey: "pinned")
    prefs.set("light", forKey: "themePref")
    prefs.set(272, forKey: "floatWidth")
    prefs.set(440, forKey: "floatHeight")
    let bridge = BridgeClient(discoveryURL: URL(fileURLWithPath: CommandLine.arguments[2]))
    let options = LaunchOptions(modeOverride: scenario == "float" ? "float" : nil)
    let controller = AppDelegate(options: options, defaults: prefs, bridge: bridge)
    let panel = controller.prepareFloatingPanel()
    panel.alphaValue = 0
    let web = panel.contentView!.subviews.first as! WKWebView
    let expectedMode = scenario == "mini" ? "mini" : "float"
    var closing = false
    _ = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification,
                                                object: app, queue: .main) { _ in
        let prefs = UserDefaults(suiteName: domain)!
        defer { prefs.removePersistentDomain(forName: domain) }
        precondition(closing)
        precondition(prefs.string(forKey: "mode") == expectedMode)
        precondition(prefs.object(forKey: "pinned") as? Bool == false)
        precondition(prefs.string(forKey: "themePref") == "light")
        precondition(prefs.double(forKey: "anchorRightX") == panel.frame.maxX)
        precondition(prefs.double(forKey: "anchorTopY") == panel.frame.maxY)
        precondition(prefs.double(forKey: "floatWidth") == 272)
        precondition(prefs.double(forKey: "floatHeight") == 440)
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
            throw NSError(domain: "WindowChecks", code: 1, userInfo: [NSLocalizedDescriptionKey: predicate])
        }
        do {
            try await waitFor("document.documentElement.dataset.theme === 'light' && document.querySelector('[data-action=close-window]')")
            if scenario != "float" {
                try await waitFor("document.querySelector('.tinybar')")
                precondition(panel.frame.width == kMiniWidth)
            }
            if scenario != "float" && scenario != "mini" {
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
            if scenario == "shared" {
                let script = try String(contentsOfFile: "tests/MultiGroupChecks.js", encoding: .utf8)
                let result = try await web.evaluateJavaScript(script)
                guard result as? String == "ok" else {
                    print("Shared Bot DOM check failed: \(String(describing: result))")
                    exit(2)
                }
            }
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
