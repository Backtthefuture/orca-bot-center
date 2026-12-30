import AppKit

// How the docked window presents itself. "dock-left" stays the one saved mode;
// wing or drawer is derived from the preference, the screen and the host.
enum DockLayoutPreference: String, CaseIterable {
    case auto, wing, drawer

    var title: String {
        switch self {
        case .auto: return "自动（大屏连体 / 小屏抽屉）"
        case .wing: return "始终连体左翼"
        case .drawer: return "始终左缘抽屉"
        }
    }
}

enum DockPresentation { case wing, drawer }

// Up to a 14" MacBook at its default scale. A 13" Air is 1440 or 1470.
let kCompactScreenWidth: CGFloat = 1512
let kWingCornerRadius: CGFloat = 12
let kDrawerStripWidth: CGFloat = 8
let kDrawerMinWidth: CGFloat = 260
let kDrawerMaxWidth: CGFloat = 280
let kDrawerOpenDelay: TimeInterval = 0.12
let kDrawerCloseDelay: TimeInterval = 0.35
let kDrawerSlide: TimeInterval = 0.2

func resolveDockPresentation(_ preference: DockLayoutPreference, screen: NSRect, visible: NSRect,
                             fullScreen: Bool) -> DockPresentation {
    // Nothing can stand beside an exclusive full-screen window, whatever the choice.
    if fullScreen { return .drawer }
    switch preference {
    case .drawer: return .drawer
    case .wing: return .wing
    case .auto:
        return screen.width <= kCompactScreenWidth || visible.width - kMinDockWidth < kMinimumOrcaWidth
            ? .drawer : .wing
    }
}

// Public window metadata cannot always tell a zoomed window from a full-screen
// one: with a hidden Dock below a notch both have the same frame. Report when
// the geometry alone is proof, and otherwise let the AX attribute decide.
enum FullScreenEvidence { case no, ambiguous, yes }

func fullScreenEvidence(_ rect: NSRect, screen: NSRect, visible: NSRect, notch: CGFloat) -> FullScreenEvidence {
    guard rect.minX <= screen.minX + 1, rect.maxX >= screen.maxX - 1, rect.minY <= screen.minY + 1,
          rect.maxY >= screen.maxY - notch - 1 else { return .no }
    return rect.maxY > visible.maxY + 1 ? .yes : .ambiguous
}

struct DrawerFrames: Equatable {
    let strip: NSRect
    let open: NSRect
}

// Both stay below the menu bar. The strip is only as tall as it needs to be to
// find it without looking, so that Orca's own corners remain clickable.
func computeDrawerFrames(screen: NSRect, visible: NSRect, fullScreen: Bool, width: CGFloat) -> DrawerFrames {
    let x = fullScreen ? screen.minX : visible.minX
    let bottom = fullScreen ? screen.minY : visible.minY
    let height = visible.maxY - bottom
    let open = NSRect(x: x, y: bottom, width: min(kDrawerMaxWidth, max(kDrawerMinWidth, width)), height: height)
    let stripHeight = min(height, min(420, max(160, (height * 0.5).rounded())))
    let strip = NSRect(x: x, y: bottom + ((height - stripHeight) / 2).rounded(),
                       width: kDrawerStripWidth, height: stripHeight)
    return DrawerFrames(strip: strip, open: open)
}

// A drag of Orca past the space on its left moves both windows as one body. The
// wing keeps its width and slides out of view; nothing ever lies over Orca.
func attachedWingFrame(orcaRect: NSRect, width: CGFloat) -> NSRect {
    NSRect(x: orcaRect.minX - width, y: orcaRect.minY, width: width, height: orcaRect.height)
}

// Stage Manager, minimizing and zooming scale Orca over about half a second.
// Those in-between frames are a picture, not a place to dock to: leave with the
// first of them, and join again where Orca comes to rest.
struct HostMotion {
    private(set) var rest: NSRect?
    private var last: NSRect?
    private var lastChange: TimeInterval = 0
    private(set) var animating = false

    // Returns the frame to dock to, or nil while the wing should stay hidden.
    mutating func dock(_ rect: NSRect, foreground: Bool, userDriven: Bool, now: TimeInterval) -> NSRect? {
        defer { last = rect }
        let changed = last != rect
        if changed { lastChange = now }
        if userDriven { animating = false; rest = rect; return rect }
        if let last, abs(last.width - rect.width) > 2, abs(last.height - rect.height) > 2 { animating = true }
        guard animating else { rest = rect; return rect }
        if let rest, abs(rect.minX - rest.minX) <= 4, abs(rect.width - rest.width) <= 64,
           abs(rect.height - rest.height) <= 16, foreground || !changed {
            if rect == rest { animating = false }
            return rest
        }
        // In the background this may just as well be a thumbnail.
        if foreground, !changed, now - lastChange > 0.09 { animating = false; rest = rect; return rect }
        return nil
    }

    // Orca left the screen. It returns to the same place, most likely animated.
    mutating func hostHidden() { if rest != nil { animating = true }; last = nil }
}

func navigationColor(theme: String) -> NSColor {
    theme == "light" ? NSColor(srgbRed: 0.957, green: 0.925, blue: 0.867, alpha: 1)
        : NSColor(srgbRed: 0.043, green: 0.118, blue: 0.188, alpha: 1)
}

// The slim edge of a closed drawer. It takes the pointer, never the keyboard.
final class DrawerHandleView: NSView {
    var onEnter: (() -> Void)?
    var onLeave: (() -> Void)?
    var onPress: (() -> Void)?
    var theme = "dark" { didSet { needsDisplay = true } }
    private var hovering = false { didSet { needsDisplay = true } }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self))
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseEntered(with event: NSEvent) { hovering = true; onEnter?() }
    override func mouseExited(with event: NSEvent) { hovering = false; onLeave?() }
    override func mouseDown(with event: NSEvent) { onPress?() }

    override func draw(_ dirtyRect: NSRect) {
        navigationColor(theme: theme).withAlphaComponent(hovering ? 1 : 0.86).setFill()
        bounds.fill()
        let accent = theme == "light" ? NSColor(srgbRed: 0.137, green: 0.373, blue: 0.314, alpha: 1)
            : NSColor(srgbRed: 0.424, green: 0.871, blue: 0.969, alpha: 1)
        accent.withAlphaComponent(hovering ? 1 : 0.6).setFill()
        let length = min(bounds.height * 0.4, 96)
        NSBezierPath(roundedRect: NSRect(x: bounds.midX - 1.5, y: bounds.midY - length / 2, width: 3, height: length),
                     xRadius: 1.5, yRadius: 1.5).fill()
    }
}

// Orca's own window has rounded corners, which would show two notches of
// wallpaper in the middle of the joined shell. This strip fills them from
// BEHIND Orca, so it can never cover any of Orca's content or take a click.
final class SeamBacking {
    static let width: CGFloat = 28
    private let window: NSWindow

    init() {
        window = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        window.title = "Bot 指挥台接缝衬底"
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.ignoresMouseEvents = true
        window.hasShadow = false
        window.level = .normal
        window.collectionBehavior = [.fullScreenNone, .ignoresCycle]
        window.setAccessibilityElement(false)
    }

    func update(orcaRect: NSRect, theme: String) {
        window.backgroundColor = navigationColor(theme: theme)
        let frame = NSRect(x: orcaRect.minX, y: orcaRect.minY, width: Self.width, height: orcaRect.height)
        if window.frame != frame { window.setFrame(frame, display: true) }
    }

    func order(behind number: Int) { window.order(.below, relativeTo: number) }
    func hide() { if window.isVisible { window.orderOut(nil) } }
}

// MARK: - Replacing an instance that was built from other sources

func floatSourceDigest(_ bundle: URL?) -> String? {
    guard let file = bundle?.appendingPathComponent("Contents/Resources/FloatSource.sha256"),
          let text = try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
          text.count == 64 else { return nil }
    return text
}

// A bundle can be replaced in place under a running process. Its launch date
// then predates the executable that is on disk now.
func isOutdatedInstance(digest: String?, launched: Date?, installed: Date?, expected: String?) -> Bool {
    guard let expected else { return false }
    if digest != expected { return true }
    guard let launched, let installed else { return false }
    return launched < installed
}
