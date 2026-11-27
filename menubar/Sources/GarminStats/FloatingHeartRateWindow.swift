import AppKit
import GarminStatsCore

/// Small see-through window with the live reading and chart, shown during live sessions.
/// It never takes focus from the app you're using. Drag it anywhere (the position is
/// remembered); right-click it for options.
final class FloatingHeartRatePanel: NSPanel {
    static let size = NSSize(width: 260, height: 136)
    static let autosaveName = "LiveHeartRateWindow"

    let content = FloatingHeartRateView(frame: NSRect(origin: .zero, size: size))

    init() {
        super.init(contentRect: NSRect(origin: .zero, size: Self.size),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false // this app is never active
        isReleasedWhenClosed = false
        animationBehavior = .none
        contentView = content
        let saved = UserDefaults.standard.string(forKey: "NSWindow Frame \(Self.autosaveName)") != nil
        setFrameAutosaveName(Self.autosaveName)
        setContentSize(Self.size)
        if !saved || !isMostlyOnScreen { placeDefault() }
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    /// False when a saved position is on a display that is no longer connected.
    var isMostlyOnScreen: Bool {
        NSScreen.screens.contains { $0.frame.contains(NSPoint(x: frame.midX, y: frame.midY)) }
    }

    /// Top right of the main display, below the menu bar.
    func placeDefault() {
        guard let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        setFrameOrigin(NSPoint(x: visible.maxX - frame.width - 24, y: visible.maxY - frame.height - 24))
    }

    func apply(_ prefs: Preferences) {
        switch prefs.floatingLevel {
        case .onTop:
            level = .floating
            // Also over full-screen apps, on every Space.
            collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        case .desktop:
            // Above the desktop icons, below every app window; stays put in Mission Control.
            level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)) + 1)
            collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
        }
        ignoresMouseEvents = prefs.floatingLocked
        content.clear = prefs.floatingClear
    }
}

final class FloatingHeartRateView: NSView {
    /// Right-click menu, supplied by the app.
    var menuProvider: (@MainActor () -> NSMenu?)?
    var clear = false { didSet { if clear != oldValue { applyStyle() } } }

    let chart = LiveChartView(frame: NSRect(x: 4, y: 6, width: 252, height: 60))
    private let backdrop = NSVisualEffectView()
    private let heart = NSImageView()
    private let value = NSTextField(labelWithString: "…")
    private let unit = NSTextField(labelWithString: "bpm")
    private let detail = NSTextField(labelWithString: "")

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.cornerRadius = 16
        layer?.masksToBounds = true

        backdrop.frame = bounds
        backdrop.autoresizingMask = [.width, .height]
        backdrop.material = .hudWindow
        backdrop.blendingMode = .behindWindow
        backdrop.state = .active
        addSubview(backdrop)

        let config = NSImage.SymbolConfiguration(pointSize: 20, weight: .semibold)
        heart.image = NSImage(systemSymbolName: "heart.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(config)
        heart.contentTintColor = .systemRed
        heart.frame = NSRect(x: 14, y: 96, width: 26, height: 26)

        value.font = .monospacedDigitSystemFont(ofSize: 40, weight: .semibold)
        value.textColor = .labelColor
        unit.font = .systemFont(ofSize: 13, weight: .medium)
        unit.textColor = .secondaryLabelColor

        detail.font = .monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        detail.textColor = .secondaryLabelColor
        detail.lineBreakMode = .byTruncatingTail
        detail.frame = NSRect(x: 16, y: 68, width: 228, height: 16)

        for view in [heart, value, unit, detail, chart] as [NSView] { addSubview(view) }
        layoutReading()
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        applyStyle()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func update(value text: String, detail line: String, points: [LivePoint], start: Date, end: Date) {
        if value.stringValue != text {
            value.stringValue = text
            layoutReading()
        }
        if detail.stringValue != line { detail.stringValue = line }
        chart.points = points
        chart.start = start
        chart.end = end
        setAccessibilityLabel("Live heart rate \(text) bpm. \(line)")
    }

    /// Large number after the heart, with "bpm" on the same baseline.
    private func layoutReading() {
        value.sizeToFit()
        unit.sizeToFit()
        value.setFrameOrigin(NSPoint(x: 44, y: 84))
        let baseline = value.frame.minY - (value.font?.descender ?? 0)
        unit.setFrameOrigin(NSPoint(x: value.frame.maxX + 2,
                                    y: baseline + (unit.font?.descender ?? 0) - 1))
    }

    private func applyStyle() {
        backdrop.isHidden = clear
        // Nearly invisible fill so the clear window still receives clicks for dragging.
        layer?.backgroundColor = clear ? NSColor.black.withAlphaComponent(0.02).cgColor : nil
        let shadow: NSShadow? = clear ? {
            let s = NSShadow()
            s.shadowColor = NSColor.black.withAlphaComponent(0.6)
            s.shadowBlurRadius = 3
            s.shadowOffset = NSSize(width: 0, height: -1)
            return s
        }() : nil
        for view in [value, unit, detail, heart, chart] as [NSView] { view.shadow = shadow }
    }

    // The whole window is one drag handle; subviews never take the click.
    override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
    override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func menu(for event: NSEvent) -> NSMenu? { menuProvider?() }
}
