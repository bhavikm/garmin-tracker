import Foundation

/// Where the floating live heart-rate window sits.
public enum FloatingLevel: String, CaseIterable, Sendable {
    /// Above all windows, including full-screen apps.
    case onTop
    /// Just above the desktop icons, behind other windows.
    case desktop
}

public struct Preferences: Equatable, Sendable {
    public static let heartRateWindows = [15, 30, 60, 120]
    public static let refreshIntervals = [5, 10, 15, 30, 60]
    static let storageKey = "preferences"

    /// Stats shown in the menu bar, always in `StatKind.allCases` order.
    public private(set) var barStats: [StatKind] = StatKind.defaults
    public static let quickViewLimit = 5
    public static let quickViewDefaults: [StatKind] = [.steps, .heartRate, .sleepScore, .stress]
    /// Independent of the status item. New choices are appended, in selection order.
    public private(set) var yesterdayStats = quickViewDefaults

    public mutating func setYesterdayStats(_ stats: [StatKind]) {
        var seen = Set<StatKind>()
        yesterdayStats = Array(stats.filter { seen.insert($0).inserted }.prefix(Self.quickViewLimit))
    }
    public var heartRateWindowMinutes = 30
    public var refreshMinutes = 10
    public var showIcons = true
    /// Adds ↑/↓ after resting heart rate or sleep score when outside your usual range.
    public var markUnusual = false
    /// Maximum heart rate for live-session zones (as set on the watch); nil hides zones.
    public var maxHeartRate: Int?
    public static let maxHeartRateRange = 100...230
    /// Optional private dashboard address opened from the menu.
    public var dashboardURL: URL?
    /// Shows a movable window with the live reading and chart during live sessions.
    public var floatingWindow = false
    public var floatingLevel = FloatingLevel.onTop
    /// No frosted background: only the number, text and line show over what's behind.
    public var floatingClear = false
    /// Clicks pass through the window, so it can't be moved by accident.
    public var floatingLocked = false

    public init() {}

    public func shows(_ kind: StatKind) -> Bool { barStats.contains(kind) }

    public mutating func setShown(_ kind: StatKind, _ shown: Bool) {
        var selected = Set(barStats)
        if shown { selected.insert(kind) } else { selected.remove(kind) }
        barStats = StatKind.allCases.filter(selected.contains)
    }

    public static func load(_ defaults: UserDefaults) -> Preferences {
        guard let data = defaults.data(forKey: storageKey),
              let stored = try? JSONDecoder().decode(Stored.self, from: data)
        else { return Preferences() }
        var prefs = Preferences()
        if let stats = stored.yesterdayStats {
            prefs.setYesterdayStats(stats.compactMap(StatKind.init(rawValue:)))
        }
        if let stats = stored.barStats {
            // Ignore names from newer or older versions instead of discarding the selection.
            let known = Set(stats.compactMap(StatKind.init(rawValue:)))
            prefs.barStats = StatKind.allCases.filter(known.contains)
        }
        if let value = stored.heartRateWindowMinutes, heartRateWindows.contains(value) {
            prefs.heartRateWindowMinutes = value
        }
        if let value = stored.refreshMinutes, refreshIntervals.contains(value) {
            prefs.refreshMinutes = value
        }
        prefs.showIcons = stored.showIcons ?? true
        prefs.markUnusual = stored.markUnusual ?? false
        prefs.maxHeartRate = stored.maxHeartRate.flatMap { maxHeartRateRange.contains($0) ? $0 : nil }
        prefs.dashboardURL = stored.dashboardURL.flatMap(validDashboardURL)
        prefs.floatingWindow = stored.floatingWindow ?? false
        prefs.floatingLevel = stored.floatingLevel.flatMap(FloatingLevel.init(rawValue:)) ?? .onTop
        prefs.floatingClear = stored.floatingClear ?? false
        prefs.floatingLocked = stored.floatingLocked ?? false
        return prefs
    }

    public func save(_ defaults: UserDefaults) {
        let stored = Stored(barStats: barStats.map(\.rawValue),
                            yesterdayStats: yesterdayStats.map(\.rawValue),
                            heartRateWindowMinutes: heartRateWindowMinutes,
                            refreshMinutes: refreshMinutes, showIcons: showIcons,
                            markUnusual: markUnusual, maxHeartRate: maxHeartRate,
                            dashboardURL: dashboardURL?.absoluteString,
                            floatingWindow: floatingWindow, floatingLevel: floatingLevel.rawValue,
                            floatingClear: floatingClear, floatingLocked: floatingLocked)
        if let data = try? JSONEncoder().encode(stored) { defaults.set(data, forKey: Self.storageKey) }
    }

    /// Only https addresses (or loopback http for a local dashboard) are opened.
    public static func validDashboardURL(_ text: String) -> URL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let host = url.host, !host.isEmpty else { return nil }
        if url.scheme == "https" { return url }
        if url.scheme == "http", ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host) { return url }
        return nil
    }

    private struct Stored: Codable {
        var barStats: [String]?
        var yesterdayStats: [String]?
        var heartRateWindowMinutes: Int?
        var refreshMinutes: Int?
        var showIcons: Bool?
        var markUnusual: Bool?
        var maxHeartRate: Int?
        var dashboardURL: String?
        var floatingWindow: Bool?
        var floatingLevel: String?
        var floatingClear: Bool?
        var floatingLocked: Bool?
    }
}
