import AppKit
import GarminStatsCore

@MainActor
final class AppController: NSObject, NSApplicationDelegate, NSMenuDelegate {
    nonisolated static let bundleID = "org.garmin-tracker.menubar"
    /// A named suite so the app bundle and the `--print` command share preferences.
    /// (Inside the app bundle that domain is already the standard one.)
    nonisolated(unsafe) static let defaults = Bundle.main.bundleIdentifier == bundleID
        ? UserDefaults.standard : UserDefaults(suiteName: bundleID) ?? .standard

    nonisolated static func builder(_ prefs: Preferences) -> SnapshotBuilder {
        SnapshotBuilder(heartRateWindowMinutes: prefs.heartRateWindowMinutes,
                        usesMetric: Locale.current.measurementSystem != .us)
    }

    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let fixture = FixtureTransport.fromEnvironment()
    /// One "slow down" deadline for every request made with the key.
    private let gate = RateLimitGate()
    private lazy var service = StatsService(transport: fixture ?? URLSessionTransport(), gate: gate)
    /// Past days for personal baselines; fixtures use a throwaway cache, never the real one.
    private lazy var history = HistoryService(
        store: fixture == nil ? HistoryStore()
            : HistoryStore(url: FileManager.default.temporaryDirectory
                .appendingPathComponent("garmin-stats-fixture-history-\(ProcessInfo.processInfo.processIdentifier).json")),
        transport: fixture ?? URLSessionTransport(), gate: gate,
        isKeyCurrent: { [usesKeychain = fixture == nil] key in !usesKeychain || KeyStore().stillHolds(key) })
    private var baselines: [StatKind: Baseline] = [:]
    private var yesterday: (day: String, entry: HistoryDay)?
    private let keyStore = KeyStore()
    private var prefs = Preferences.load(AppController.defaults)
    private var state = ServiceState()
    private var key: String?
    private var ticker: Timer?
    private var layoutCheck: Task<Void, Never>?
    private var refreshing = false
    /// A refresh requested while one was running (e.g. a new key); runs when it finishes.
    private var pendingRefresh: Bool?
    /// Timed live heart-rate session from a broadcasting watch (kept after it ends for status).
    private var live: LiveHeartRateSession?
    private let liveMonitor = LiveHeartRateMonitor()
    private var liveTicker: Timer?
    private weak var liveStatusItem: NSMenuItem?
    private weak var liveChart: LiveChartView?
    private weak var liveSummaryItem: NSMenuItem?
    private weak var liveZonesItem: NSMenuItem?
    /// Movable live heart-rate window (created on first use, kept for its position).
    private var floating: FloatingHeartRatePanel?
    private var floatingHideTimer: Timer?
    /// Live heart rate needs the Bluetooth usage description in the app bundle's Info.plist.
    private var liveAvailable: Bool {
        Bundle.main.object(forInfoDictionaryKey: "NSBluetoothAlwaysUsageDescription") != nil
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let id = Bundle.main.bundleIdentifier,
           NSRunningApplication.runningApplications(withBundleIdentifier: id).count > 1 {
            NSApp.terminate(nil)
            return
        }
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        statusItem.button?.imagePosition = .imageOnly
        let center = NotificationCenter.default
        if let window = statusItem.button?.window {
            for name in [NSWindow.didMoveNotification, NSWindow.didChangeOcclusionStateNotification] {
                center.addObserver(self, selector: #selector(scheduleLayoutCheck), name: name, object: window)
            }
        }
        center.addObserver(self, selector: #selector(scheduleLayoutCheck),
                           name: NSApplication.didChangeScreenParametersNotification, object: nil)
        scheduleLayoutCheck()
        key = fixture == nil ? keyStore.read() : "fixture"
        render()
        // A minute tick covers the refresh interval, day changes and missed timers during sleep.
        ticker = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refreshIfDue() }
        }
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(10))
                self?.refresh()
            }
        }
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willSleepNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.stopLive(.stopped) }
        }
        liveMonitor.onEvent = { [weak self] event in
            // CoreBluetooth delivers on the main queue.
            MainActor.assumeIsolated { self?.handleLive(event) }
        }
        refresh()
        if key == nil { promptForKey() }
    }

    // MARK: Live heart rate

    private func startLive(minutes: Int) {
        liveMonitor.stop()
        live = LiveHeartRateSession(start: Date(), minutes: minutes)
        floatingHideTimer?.invalidate()
        liveMonitor.start()
        liveTicker?.invalidate()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tickLive() }
        }
        // Common modes keep the value updating while the menu is open.
        RunLoop.main.add(timer, forMode: .common)
        liveTicker = timer
        render()
    }

    private func stopLive(_ reason: LiveHeartRateSession.EndReason) {
        guard live?.isActive == true else { return }
        live?.end(reason, at: Date())
        finishLiveIfEnded()
    }

    private func handleLive(_ event: LiveHeartRateMonitor.Event) {
        guard live?.isActive == true else { return }
        let now = Date()
        switch event {
        case .found(let name): live?.found(name: name, at: now)
        case .sample(let sample): live?.receive(sample, at: now)
        case .disconnected: live?.lostConnection(at: now)
        case .unavailable(let reason): live?.end(reason, at: now)
        }
        finishLiveIfEnded()
    }

    private func tickLive() {
        // Readings stopped on a connection that is still up: reconnect actively.
        if live?.tick(now: Date()) == true, live?.phase == .signalLost { liveMonitor.reconnect() }
        finishLiveIfEnded()
    }

    private func finishLiveIfEnded() {
        if let live, !live.isActive, liveTicker != nil {
            liveMonitor.stop()
            liveTicker?.invalidate()
            liveTicker = nil
            // Keep the floating window up briefly with the summary, then hide it.
            floatingHideTimer?.invalidate()
            floatingHideTimer = Timer.scheduledTimer(withTimeInterval: LiveHeartRateSession.floatingLinger,
                                                     repeats: false) { [weak self] _ in
                MainActor.assumeIsolated { self?.updateFloating() }
            }
        }
        liveStatusItem?.title = liveStatus() ?? ""
        updateLiveDetails()
        render()
    }

    /// Chart and totals for the current or last session; shown in the menu, never saved.
    private func liveSummary() -> LiveSummary? {
        live.flatMap { LiveSummary($0.points, maxHeartRate: prefs.maxHeartRate) }
    }

    /// The chart spans the session so far (at least a minute), or the whole ended session.
    private func chartEnd(_ live: LiveHeartRateSession) -> Date {
        live.isActive ? max(Date(), live.startedAt.addingTimeInterval(60)) : (live.endedAt ?? Date())
    }

    private func updateLiveDetails() {
        updateFloating()
        guard let live else { return }
        liveChart?.points = live.points
        liveChart?.start = live.startedAt
        liveChart?.end = chartEnd(live)
        let summary = liveSummary()
        liveSummaryItem?.title = summary.map { "   " + $0.headline } ?? ""
        liveSummaryItem?.isHidden = summary == nil
        liveZonesItem?.title = summary?.zoneText.map { "   " + $0 } ?? ""
        liveZonesItem?.isHidden = summary?.zoneText == nil
    }

    private func updateFloating() {
        let now = Date()
        guard prefs.floatingWindow, let live, live.showsFloating(now: now) else {
            floating?.orderOut(nil)
            return
        }
        let panel = floating ?? makeFloating()
        panel.content.update(value: live.barText(now: now),
                             detail: live.floatingDetail(now: now, maxHeartRate: prefs.maxHeartRate),
                             points: live.points, start: live.startedAt, end: chartEnd(live))
        if !panel.isVisible { panel.orderFrontRegardless() }
    }

    private func makeFloating() -> FloatingHeartRatePanel {
        let panel = FloatingHeartRatePanel()
        panel.apply(prefs)
        panel.content.menuProvider = { [weak self] in self?.floatingMenu(contextual: true) }
        floating = panel
        return panel
    }

    /// Floating window settings, in the status menu and as the window's right-click menu.
    private func floatingMenu(contextual: Bool = false) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        if contextual {
            if live?.isActive == true { menu.addItem(action("Stop live heart rate", #selector(stopLiveAction))) }
            menu.addItem(action("Hide floating window", #selector(toggleFloating)))
            menu.addItem(.separator())
        } else {
            let show = action("Show during live sessions", #selector(toggleFloating))
            show.state = prefs.floatingWindow ? .on : .off
            menu.addItem(show)
            menu.addItem(.separator())
        }
        for (level, title) in [(FloatingLevel.onTop, "Always on top"),
                               (.desktop, "On the desktop, behind windows")] {
            let item = action(title, #selector(setFloatingLevel(_:)))
            item.representedObject = level.rawValue
            item.state = prefs.floatingLevel == level ? .on : .off
            menu.addItem(item)
        }
        menu.addItem(.separator())
        let clear = action("Clear background", #selector(toggleFloatingClear))
        clear.state = prefs.floatingClear ? .on : .off
        menu.addItem(clear)
        let lock = action("Lock position (clicks pass through)", #selector(toggleFloatingLock))
        lock.state = prefs.floatingLocked ? .on : .off
        menu.addItem(lock)
        menu.addItem(action("Move to top right", #selector(resetFloatingPosition)))
        return menu
    }

    private func floatingSettingsChanged() {
        savePreferences()
        floating?.apply(prefs)
        updateFloating()
    }

    @objc private func toggleFloating() {
        prefs.floatingWindow.toggle()
        floatingSettingsChanged()
    }

    @objc private func setFloatingLevel(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let level = FloatingLevel(rawValue: raw) else { return }
        prefs.floatingLevel = level
        floatingSettingsChanged()
    }

    @objc private func toggleFloatingClear() {
        prefs.floatingClear.toggle()
        floatingSettingsChanged()
    }

    @objc private func toggleFloatingLock() {
        prefs.floatingLocked.toggle()
        floatingSettingsChanged()
    }

    @objc private func resetFloatingPosition() {
        (floating ?? makeFloating()).placeDefault()
        updateFloating()
    }

    private func liveStatus() -> String? {
        live?.statusText(now: Date(), clock: { [unowned self] in time($0) })
    }

    // MARK: Refresh

    private func refreshIfDue() {
        let now = Date()
        let interval = TimeInterval(prefs.refreshMinutes * 60)
        let dayChanged = state.snapshot.map { $0.day != calendarDay(now) } ?? false
        if dayChanged || state.lastAttempt.map({ now.timeIntervalSince($0) >= interval - 5 }) ?? true {
            refresh()
        } else {
            render()
        }
    }

    private func refresh(force: Bool = false) {
        if keyChangedElsewhere() { return } // starts its own refresh
        guard !refreshing else {
            pendingRefresh = (pendingRefresh ?? false) || force
            return
        }
        refreshing = true
        render()
        let builder = Self.builder(prefs)
        let key = self.key
        Task {
            state = await service.refresh(key: key, builder: builder, force: force)
            refreshing = false
            await updateBaselines(key: key)
            render()
            updateHistory(key: key)
            if let pending = pendingRefresh {
                pendingRefresh = nil
                refresh(force: pending)
            }
        }
    }

    /// Fetches any missing past days in the background (slowly), then recomputes baselines.
    /// Skipped while Garmin has asked to wait, or when the key changed since the refresh began.
    private func updateHistory(key: String?) {
        guard let key, key == self.key, state.retryAt.map({ $0 <= Date() }) ?? true else { return }
        Task {
            let changed = await history.update(key: key, today: calendarDay(Date())) { [weak self] day, entry in
                await self?.receiveYesterday(day, entry: entry, key: key)
            }
            guard key == self.key else { return }
            if changed { await updateBaselines(key: key) }
            render()
        }
    }

    private func receiveYesterday(_ day: String, entry: HistoryDay, key: String) {
        guard key == self.key, day == previousDay(calendarDay(Date())) else { return }
        yesterday = (day, entry)
    }

    private func updateBaselines(key: String?) async {
        guard key != nil else {
            yesterday = nil
            baselines = [:]
            return
        }
        let days = await history.history(key: key)
        guard key == self.key else { return }
        let today = calendarDay(Date())
        yesterday = previousDay(today).flatMap { day in days[day].map { (day, $0) } }
        baselines = Dictionary(uniqueKeysWithValues: StatKind.allCases.map {
            ($0, Baseline.compute($0, history: days, today: today, timeZone: .current))
        })
    }

    // MARK: Menu bar

    /// A second launch from Spotlight or Finder should always give access to
    /// Settings, even if there isn't space for a single icon.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard sender.modalWindow == nil, let menu = statusItem.menu else { return true }
        DispatchQueue.main.async {
            menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
        }
        return false
    }

    @objc private func scheduleLayoutCheck() {
        layoutCheck?.cancel()
        layoutCheck = Task { [weak self] in
            // Wait for WindowServer to place the item after a resize or a display change.
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            self?.render()
        }
    }

    private func imageBudget(_ button: NSStatusBarButton) -> CGFloat? {
        guard let window = button.window, let screen = window.screen,
              let safeArea = screen.auxiliaryTopRightArea, window.windowNumber > 0 else { return nil }
        // AppKit reports a placeholder frame for a hidden item. Ask WindowServer
        // for just our own window's actual bounds. Its array takes raw window IDs.
        var id = UnsafeRawPointer(bitPattern: window.windowNumber)
        guard let ids = CFArrayCreate(nil, &id, 1, nil),
              let info = CGWindowListCreateDescriptionFromArray(ids) as? [[String: Any]],
              let bounds = info.first?[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds),
              frame.maxX > screen.frame.minX, frame.maxX <= screen.frame.maxX + 2 else { return nil }
        return StatusLayout.imageBudget(rightEdge: frame.maxX, safeLeft: safeArea.minX)
    }

    private func render() {
        guard let button = statusItem.button else { return }
        let segments = Self.segments(prefs: prefs, state: state, hasKey: key != nil,
                                     live: live, now: Date(), baselines: baselines)
        let image = StatusImage.fitting(segments, budget: imageBudget(button))
        let resized = button.image?.size.width != image.size.width
        button.image = image
        if resized { scheduleLayoutCheck() }
        let summary = segments.map(\.1).joined(separator: ", ")
        button.setAccessibilityLabel("Garmin stats: " + summary)
        button.toolTip = tooltip()
    }

    nonisolated static let liveSymbol = "waveform.path.ecg"

    nonisolated static func segments(prefs: Preferences, state: ServiceState, hasKey: Bool,
                                     live: LiveHeartRateSession? = nil, now: Date = Date(),
                                     baselines: [StatKind: Baseline] = [:]) -> [(String?, String)] {
        var segments: [(String?, String)]
        if !hasKey {
            segments = [("heart.text.square", "Set key")]
        } else if state.snapshot == nil {
            segments = [("heart.text.square", state.error == nil ? "…" : "!")]
        } else if prefs.barStats.isEmpty {
            segments = [("heart.text.square", "")]
        } else {
            segments = barSegments(state.snapshot, stats: prefs.barStats).map { kind, value in
                let marker = prefs.markUnusual
                    ? unusualMarker(kind, value: state.snapshot?.reading(kind).value, baseline: baselines[kind]) : ""
                let text = value + marker
                return prefs.showIcons ? (kind.symbol, text) : (nil, "\(kind.shortLabel) \(text)")
            }
        }
        // Keep showing the last good values, flagged, when the latest refresh failed.
        if state.error != nil && state.snapshot != nil { segments.append(("exclamationmark.triangle", "")) }
        // During a live session the live reading replaces the synced heart-rate average (or
        // leads the bar when that stat is hidden). It needs no API key.
        if let live, live.isActive {
            let text = live.barText(now: now)
            let segment: (String?, String) = prefs.showIcons ? (liveSymbol, text) : (nil, "Live \(text)")
            if hasKey, state.snapshot != nil, !prefs.barStats.isEmpty,
               let index = prefs.barStats.firstIndex(of: .heartRate) {
                segments[index] = segment
            } else if hasKey, state.snapshot != nil, !prefs.barStats.isEmpty {
                segments.insert(segment, at: 0)
            } else {
                segments = [segment]
            }
        }
        return segments
    }

    private func tooltip() -> String {
        var lines = ["Garmin Stats"]
        if let success = state.lastSuccess { lines.append("Updated \(time(success))") }
        if let error = state.error { lines.append(error.message) }
        return lines.joined(separator: "\n")
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let now = Date()
        let today = now.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
        menu.addItem(label("Garmin Stats · \(today)", bold: true))
        let snapshot = state.snapshot.flatMap { $0.day == calendarDay(now) ? $0 : nil }
        let watch = snapshot?.latestHeartRateSample.map { "Watch reading \(time($0))" }
        if let watch, state.error == nil {
            menu.addItem(label(statusLine() + " · " + watch))
        } else {
            menu.addItem(label(statusLine()))
            if let watch { menu.addItem(label(watch)) }
        }
        if let status = liveStatus(), let live {
            let item = label(status)
            liveStatusItem = item
            menu.addItem(item)
            if live.isActive || !live.points.isEmpty {
                let chart = NSMenuItem()
                let view = LiveChartView(frame: .zero)
                chart.view = view
                liveChart = view
                menu.addItem(chart)
                let summary = label("")
                liveSummaryItem = summary
                menu.addItem(summary)
                if prefs.maxHeartRate != nil {
                    let zones = label("")
                    liveZonesItem = zones
                    menu.addItem(zones)
                }
                updateLiveDetails()
            }
        }
        menu.addItem(.separator())

        let builder = Self.builder(prefs)
        if let day = previousDay(calendarDay(now)), let date = startOfDay(day) {
            let entry = yesterday.flatMap {
                $0.day == day && $0.entry.isComplete(day: day, timeZone: .current) ? $0.entry : nil
            }
            menu.addItem(yesterdayMenu(date: date, entry: entry, builder: builder))
            menu.addItem(.separator())
        }
        menu.addItem(label("Today", bold: true))
        for kind in StatKind.allCases {
            let reading = snapshot?.reading(kind)
            let item = action(kind.title, #selector(toggleStat(_:)))
            item.representedObject = kind.rawValue
            item.state = prefs.shows(kind) ? .on : .off
            item.image = symbol(kind.symbol, size: 13)
            let baseline = baselines[kind]
            let range = builder.menuRange(kind, baseline)
            let detail = reading?.detail ?? StatReading.missing
            // Preserve explicit yesterday labels for fallback readings after midnight.
            let subtitle = kind == .heartRate || (kind == .bodyBattery && detail.contains("yesterday"))
                ? detail : range
            let value = kind.withUnit(reading?.compact ?? StatReading.missing)
            item.attributedTitle = MenuText.row(kind.title, value: value, subtitle: subtitle,
                trend: range == nil ? nil : baseline.map { "7 d " + sparkline($0.recent) })
            let hint = prefs.shows(kind) ? "Click to hide from the menu bar" : "Click to show in the menu bar"
            item.toolTip = [detail, builder.baselineText(kind, baseline), hint].compactMap { $0 }.joined(separator: "\n")
            item.setAccessibilityLabel("\(kind.title), \(detail)")
            menu.addItem(item)
        }
        menu.addItem(label("✓  Shown in today’s menu bar"))
        menu.addItem(.separator())
        if liveAvailable { menu.addItem(liveMenu()) }
        let refresh = action("Refresh now", #selector(refreshNow), key: "r")
        refresh.image = symbol("arrow.clockwise", size: 13)
        refresh.isEnabled = key != nil && !refreshing
        menu.addItem(refresh)
        if prefs.dashboardURL != nil {
            let dashboard = action("Open dashboard", #selector(openDashboard), key: "d")
            dashboard.image = symbol("rectangle.grid.2x2", size: 13)
            menu.addItem(dashboard)
        }
        menu.addItem(settingsMenu())
        menu.addItem(.separator())
        menu.addItem(action("Quit Garmin Stats", #selector(quit), key: "q"))
    }

    private func yesterdayMenu(date: Date, entry: HistoryDay?, builder: SnapshotBuilder) -> NSMenuItem {
        let day = date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
        let item = NSMenuItem(title: "Yesterday", action: nil, keyEquivalent: "")
        item.image = symbol("calendar", size: 13)
        let values = prefs.yesterdayStats.map { builder.dailyValue($0, entry: entry) }
        item.attributedTitle = MenuText.quickView(date: day, stats: prefs.yesterdayStats, values: values)
        let spoken = zip(prefs.yesterdayStats, values).map { "\($0.dailyTitle) \($1)" }
        item.setAccessibilityLabel((["Yesterday", day] + spoken).joined(separator: ", "))
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        submenu.addItem(label("Yesterday · \(day)", bold: true))
        if let entry {
            submenu.addItem(label("Fetched \(time(entry.fetched))"))
        } else {
            submenu.addItem(label(key == nil ? "Add a Garmin API key in Settings" : "No history for this day yet"))
        }
        submenu.addItem(.separator())
        for kind in StatKind.allCases {
            let value = builder.dailyValue(kind, entry: entry)
            let row = label("\(kind.dailyTitle)  \(value)")
            row.attributedTitle = MenuText.row(kind.dailyTitle, value: value, width: 245)
            row.image = symbol(kind.symbol, size: 13)
            submenu.addItem(row)
        }
        submenu.addItem(.separator())
        submenu.addItem(action("Edit quick view…", #selector(editQuickView)))
        item.submenu = submenu
        return item
    }

    @objc private func editQuickView() {
        guard let selected = QuickViewEditor().run(prefs.yesterdayStats) else { return }
        prefs.setYesterdayStats(selected)
        savePreferences()
    }

    private func floatingSettings() -> NSMenuItem {
        let item = NSMenuItem(title: "Floating heart rate window", action: nil, keyEquivalent: "")
        item.image = symbol("macwindow.on.rectangle", size: 13)
        item.submenu = floatingMenu()
        return item
    }

    private func zonesSetting() -> NSMenuItem {
        action(prefs.maxHeartRate.map { "Max heart rate for zones: \($0)…" }
               ?? "Set max heart rate for zones…", #selector(promptForMaxHeartRate))
    }

    private func settingsMenu() -> NSMenuItem {
        let item = NSMenuItem(title: "Settings", action: nil, keyEquivalent: "")
        item.image = symbol("gearshape", size: 13)
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(label("Menu bar", bold: true))
        let count = "\(prefs.yesterdayStats.count) of \(Preferences.quickViewLimit)"
        menu.addItem(action("Yesterday quick view (\(count))…", #selector(editQuickView)))
        menu.addItem(choiceMenu("Heart rate average", Preferences.heartRateWindows,
                                prefs.heartRateWindowMinutes, #selector(setWindow(_:))))
        menu.addItem(choiceMenu("Refresh every", Preferences.refreshIntervals,
                                prefs.refreshMinutes, #selector(setInterval(_:))))
        let icons = action("Show icons", #selector(toggleIcons))
        icons.state = prefs.showIcons ? .on : .off
        menu.addItem(icons)
        let unusual = action("Mark unusual resting HR and sleep score", #selector(toggleUnusual))
        unusual.state = prefs.markUnusual ? .on : .off
        unusual.toolTip = "Adds ↑ or ↓ in the menu bar when outside the range of most of your last 28 days"
        menu.addItem(unusual)
        menu.addItem(.separator())

        if liveAvailable {
            menu.addItem(label("Live sessions", bold: true))
            menu.addItem(floatingSettings())
            menu.addItem(zonesSetting())
            menu.addItem(.separator())
        }
        menu.addItem(label("Connections", bold: true))
        menu.addItem(action(prefs.dashboardURL == nil ? "Set dashboard address…" : "Change dashboard address…",
                            #selector(promptForDashboard)))
        // Fixture mode never offers to change the real key in the keychain.
        if fixture == nil {
            menu.addItem(action(key == nil ? "Add Garmin API key…" : "Replace Garmin API key…",
                                #selector(promptForKey)))
            if key != nil { menu.addItem(action("Remove Garmin API key", #selector(removeKey))) }
        }
        if Bundle.main.bundleIdentifier != nil {
            menu.addItem(.separator())
            let login = action("Open at login", #selector(toggleLogin))
            login.state = LoginItem.isEnabled ? .on : .off
            menu.addItem(login)
        }
        item.submenu = menu
        return item
    }

    private func liveMenu() -> NSMenuItem {
        if live?.isActive == true {
            let stop = action("Stop live heart rate", #selector(stopLiveAction), key: "l")
            stop.image = symbol(Self.liveSymbol, size: 13)
            return stop
        }
        let item = NSMenuItem(title: "Live heart rate", action: nil, keyEquivalent: "")
        item.image = symbol(Self.liveSymbol, size: 13)
        let submenu = NSMenu()
        submenu.addItem(label("First turn on Broadcast Heart Rate on the watch"))
        for minutes in LiveHeartRateSession.durations {
            let choice = action("For \(minutes) minutes", #selector(startLiveAction(_:)))
            choice.tag = minutes
            submenu.addItem(choice)
        }
        submenu.addItem(.separator())
        submenu.addItem(floatingSettings())
        submenu.addItem(zonesSetting())
        item.submenu = submenu
        return item
    }

    private func statusLine() -> String {
        if key == nil { return "No Garmin Personal API key saved" }
        if refreshing { return "Updating…" }
        var text = state.lastSuccess.map { "Updated \(time($0))" } ?? "Not updated yet"
        if let error = state.error {
            text += " · " + error.message
            if let retry = state.retryAt { text += ", retry \(time(retry))" }
        }
        return text
    }

    private func label(_ text: String, bold: Bool = false) -> NSMenuItem {
        let item = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        item.isEnabled = false
        if bold {
            item.attributedTitle = NSAttributedString(string: text, attributes: [
                .font: NSFont.menuFont(ofSize: 0).withWeight(.semibold),
                .foregroundColor: NSColor.labelColor,
            ])
        }
        return item
    }

    private func action(_ title: String, _ selector: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        return item
    }

    private func choiceMenu(_ title: String, _ values: [Int], _ current: Int, _ selector: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: "\(title): \(current) min", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        for value in values {
            let choice = action("\(value) minutes", selector)
            choice.tag = value
            choice.state = value == current ? .on : .off
            submenu.addItem(choice)
        }
        item.submenu = submenu
        return item
    }

    private func time(_ date: Date) -> String {
        Calendar.current.isDateInToday(date)
            ? date.formatted(date: .omitted, time: .shortened)
            : date.formatted(date: .abbreviated, time: .shortened)
    }

    // MARK: Actions

    @objc private func toggleStat(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let kind = StatKind(rawValue: raw) else { return }
        prefs.setShown(kind, !prefs.shows(kind))
        savePreferences()
    }

    @objc private func setWindow(_ sender: NSMenuItem) {
        let oldBuilder = Self.builder(prefs)
        prefs.heartRateWindowMinutes = sender.tag
        savePreferences()
        let builder = Self.builder(prefs)
        let needsRefresh = state.snapshot.map {
            builder.needsPreviousDay($0) && !oldBuilder.needsPreviousDay($0)
        } ?? false
        Task {
            state = await service.rebuild(builder: builder)
            render()
            if needsRefresh { refresh() }
        }
    }

    @objc private func setInterval(_ sender: NSMenuItem) {
        prefs.refreshMinutes = sender.tag
        savePreferences()
    }

    @objc private func toggleUnusual() {
        prefs.markUnusual.toggle()
        savePreferences()
    }

    @objc private func toggleIcons() {
        prefs.showIcons.toggle()
        savePreferences()
    }

    @objc private func refreshNow() { refresh(force: true) }

    @objc private func startLiveAction(_ sender: NSMenuItem) { startLive(minutes: sender.tag) }

    @objc private func stopLiveAction() { stopLive(.stopped) }

    @objc private func promptForMaxHeartRate() {
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 120, height: 24))
        field.placeholderString = "e.g. 185"
        field.stringValue = prefs.maxHeartRate.map(String.init) ?? ""
        let saved = ask("Max heart rate for zones",
                        "Use the maximum heart rate set on your watch (User Profile → Heart Rate Zones). "
                            + "Live sessions then show time in zones 1–5. Leave empty to hide zones.",
                        field: field)
        guard saved == true else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespaces)
        if text.isEmpty {
            prefs.maxHeartRate = nil
        } else if let value = Int(text), Preferences.maxHeartRateRange.contains(value) {
            prefs.maxHeartRate = value
        } else {
            inform("Enter a whole number between 100 and 230.")
            return
        }
        savePreferences()
    }

    @objc private func openDashboard() {
        if let url = prefs.dashboardURL { NSWorkspace.shared.open(url) }
    }

    @objc private func promptForDashboard() {
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.placeholderString = "https://garmin-personal.example.workers.dev"
        field.stringValue = prefs.dashboardURL?.absoluteString ?? ""
        let response = ask("Dashboard address",
                           "The private dashboard opened from this menu. Leave empty to remove it.",
                           field: field)
        guard response == true else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty {
            prefs.dashboardURL = nil
        } else if let url = Preferences.validDashboardURL(text) {
            prefs.dashboardURL = url
        } else {
            inform("Use an https:// address (or http://127.0.0.1 for a local dashboard).")
            return
        }
        savePreferences()
    }

    /// Picks up a key replaced or removed from Terminal (`--set-key`, `--delete-key`) while the
    /// app runs. An unreadable keychain is not treated as a change.
    private func keyChangedElsewhere() -> Bool {
        guard fixture == nil else { return false }
        let saved: String?
        switch keyStore.lookup() {
        case .found(let value): saved = value
        case .missing: saved = nil
        case .unavailable: return false
        }
        guard saved != key else { return false }
        useKey(saved)
        return true
    }

    /// Switches to another key (or none): drops everything fetched with the old one, including
    /// its history (it may be another account's) and its rate-limit pause.
    private func useKey(_ newKey: String?) {
        key = newKey
        yesterday = nil
        baselines = [:]
        let builder = Self.builder(prefs)
        Task {
            await service.reset()
            await history.reset()
            await gate.reset()
            baselines = [:]
            if newKey == nil {
                state = await service.refresh(key: nil, builder: builder)
                render()
            } else {
                state = await service.current()
                refresh(force: true)
            }
        }
    }

    @objc private func promptForKey() {
        guard fixture == nil else { return } // fixtures never touch the real keychain
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.placeholderString = "Personal API key"
        let saved = ask(
            "Garmin Personal API key",
            "Create a key in Garmin Connect → Settings → Personal API, then paste it here. "
                + "It is stored in your login keychain and only sent to Garmin.",
            field: field, extra: "Open Garmin Connect")
        if saved == nil {
            NSWorkspace.shared.open(URL(string: "https://connect.garmin.com/app/settings/personalApiToken")!)
            return
        }
        guard saved == true else { return }
        do {
            try keyStore.save(field.stringValue)
        } catch {
            inform("That key wasn't saved. Check that it was pasted completely.")
            return
        }
        let stored = keyStore.read()
        if stored != key { useKey(stored) }
    }

    @objc private func removeKey() {
        guard fixture == nil else { return }
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Remove the Garmin API key?"
        alert.informativeText = "This clears the menu bar app’s saved key and cached history on this Mac."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Remove").hasDestructiveAction = true
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        guard keyStore.delete() else {
            inform("The key couldn't be removed from the keychain. Open Keychain Access and delete "
                   + "“Garmin Stats menu bar”, or try again.")
            return
        }
        useKey(nil)
    }

    @objc private func toggleLogin() {
        do {
            if LoginItem.isEnabled { try LoginItem.disable() } else { try LoginItem.enable() }
        } catch {
            inform("Couldn't change the login item: \(error.localizedDescription)")
        }
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func savePreferences() {
        prefs.save(Self.defaults)
        render()
    }

    /// Returns true for OK, false for Cancel and nil for the optional extra button.
    @discardableResult
    private func ask(_ title: String, _ message: String, field: NSTextField, extra: String? = nil) -> Bool? {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        if let extra { alert.addButton(withTitle: extra) }
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        switch alert.runModal() {
        case .alertFirstButtonReturn: return true
        case .alertThirdButtonReturn: return nil
        default: return false
        }
    }

    private func inform(_ message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Garmin Stats"
        alert.informativeText = message
        alert.runModal()
    }
}

func symbol(_ name: String, size: CGFloat) -> NSImage? {
    let config = NSImage.SymbolConfiguration(pointSize: size, weight: .regular)
    return NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(config)
}

extension NSFont {
    func withWeight(_ weight: NSFont.Weight) -> NSFont {
        NSFont.systemFont(ofSize: pointSize, weight: weight)
    }
}

/// Draws icons and values into one template image, so the menu bar tints it correctly
/// in light, dark and highlighted states.
enum StatusImage {
    static func make(_ segments: [(String?, String)]) -> NSImage {
        draw(segments, segmentGap: 9, iconGap: 3, size: 13)
    }

    static func fitting(_ segments: [(String?, String)], budget: CGFloat?) -> NSImage {
        let normal = make(segments)
        guard let budget, normal.size.width > budget else { return normal }
        let tight = draw(segments, segmentGap: 5, iconGap: 2, size: 13)
        if tight.size.width <= budget { return tight }
        var remaining = segments
        while !remaining.isEmpty {
            for size: CGFloat in [12, 11.5, 11] {
                let small = draw(remaining, segmentGap: 4, iconGap: 1, size: size)
                if small.size.width <= budget { return small }
            }
            remaining = StatusLayout.reduced(remaining, liveSymbol: AppController.liveSymbol)
        }
        return make([("heart.text.square", "")])
    }

    private static func draw(_ segments: [(String?, String)], segmentGap: CGFloat,
                             iconGap: CGFloat, size: CGFloat) -> NSImage {
        let font = NSFont.monospacedDigitSystemFont(ofSize: size, weight: .medium)
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.black]
        let height: CGFloat = 18
        var parts: [(NSImage?, NSAttributedString)] = segments.map { name, text in
            (name.flatMap { symbol($0, size: size - 1) }, NSAttributedString(string: text, attributes: attributes))
        }
        if parts.isEmpty { parts = [(symbol("heart.text.square", size: 12), NSAttributedString())] }
        let width = parts.enumerated().reduce(CGFloat(0)) { total, entry in
            let (index, (icon, text)) = entry
            var w = total + (index > 0 ? segmentGap : 0)
            if let icon { w += icon.size.width + (text.length > 0 ? iconGap : 0) }
            return w + ceil(text.size().width)
        }
        let image = NSImage(size: NSSize(width: max(width, 1), height: height), flipped: false) { _ in
            var x: CGFloat = 0
            for (index, (icon, text)) in parts.enumerated() {
                if index > 0 { x += segmentGap }
                if let icon {
                    let y = (height - icon.size.height) / 2
                    icon.draw(in: NSRect(x: x, y: y, width: icon.size.width, height: icon.size.height))
                    x += icon.size.width + (text.length > 0 ? iconGap : 0)
                }
                let size = text.size()
                text.draw(at: NSPoint(x: x, y: (height - size.height) / 2))
                x += ceil(size.width)
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

/// Per-user LaunchAgent that opens the app at login. Removing it only affects future logins.
enum LoginItem {
    static var plist: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(AppController.bundleID).plist")
    }

    static var isEnabled: Bool { FileManager.default.fileExists(atPath: plist.path) }

    static func enable() throws {
        guard let executable = Bundle.main.executableURL?.path else { return }
        let job: [String: Any] = [
            "Label": AppController.bundleID,
            "ProgramArguments": [executable],
            "RunAtLoad": true,
            "KeepAlive": ["SuccessfulExit": false],
            "ProcessType": "Interactive",
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
        try FileManager.default.createDirectory(at: plist.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        try data.write(to: plist, options: .atomic)
    }

    static func disable() throws {
        try FileManager.default.removeItem(at: plist)
    }
}
