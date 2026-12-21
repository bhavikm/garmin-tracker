import Foundation

/// A stat the menu bar can show. Raw values are persisted in preferences.
public enum StatKind: String, CaseIterable, Codable, Sendable {
    case steps
    case heartRate = "heart_rate"
    case bodyBattery = "body_battery"
    case sleepScore = "sleep_score"
    case restingHeartRate = "resting_heart_rate"
    case stress
    case intensityMinutes = "intensity_minutes"
    case activeCalories = "active_calories"
    case floors
    case distance

    /// Shown in the menu bar until the user changes the selection.
    public static let defaults: [StatKind] = [.steps, .heartRate, .bodyBattery, .sleepScore]

    public var title: String {
        switch self {
        case .steps: "Steps"
        case .heartRate: "Heart rate (recent avg)"
        case .bodyBattery: "Body Battery"
        case .sleepScore: "Sleep score"
        case .restingHeartRate: "Resting heart rate"
        case .stress: "Stress (today avg)"
        case .intensityMinutes: "Intensity minutes"
        case .activeCalories: "Active calories"
        case .floors: "Floors climbed"
        case .distance: "Distance"
        }
    }

    /// SF Symbol used in the menu bar and menu.
    public var symbol: String {
        switch self {
        case .steps: "figure.walk"
        case .heartRate: "heart.fill"
        case .bodyBattery: "bolt.fill"
        case .sleepScore: "bed.double.fill"
        case .restingHeartRate: "heart"
        case .stress: "gauge.with.dots.needle.33percent"
        case .intensityMinutes: "flame"
        case .activeCalories: "flame.fill"
        case .floors: "stairs"
        case .distance: "map"
        }
    }

    /// Text label used when icons are turned off.
    public var shortLabel: String {
        switch self {
        case .steps: "Steps"
        case .heartRate: "HR"
        case .bodyBattery: "BB"
        case .sleepScore: "Sleep"
        case .restingHeartRate: "RHR"
        case .stress: "Stress"
        case .intensityMinutes: "IM"
        case .activeCalories: "kcal"
        case .floors: "Floors"
        case .distance: "Dist"
        }
    }

    /// Garmin source needed to compute this stat.
    public var source: Endpoint {
        switch self {
        case .heartRate: .heartRate
        case .sleepScore: .sleep
        default: .daily
        }
    }
}

public struct StatReading: Equatable, Sendable {
    public let kind: StatKind
    /// `nil` means Garmin did not provide a usable value. Zero is a real measurement.
    public let value: Double?
    /// Short text for the menu bar.
    public let compact: String
    /// Longer text for the menu.
    public let detail: String

    public static let missing = "—"
}

public typealias JSONObject = [String: Any]

public func parseObject(_ data: Data?) -> JSONObject? {
    guard let data, !data.isEmpty else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? JSONObject
}

/// Mirrors `report_metrics.number`: booleans, non-finite and out-of-range values are missing.
public func number(_ raw: Any?, minimum: Double = 0, maximum: Double? = nil) -> Double? {
    guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    let value = n.doubleValue
    guard value.isFinite, value >= minimum else { return nil }
    if let maximum, value > maximum { return nil }
    return value
}

public struct Snapshot: Sendable {
    public let day: String
    public let builtAt: Date
    public let readings: [StatKind: StatReading]
    /// Time of the newest heart-rate sample, i.e. roughly the last watch upload.
    public let latestHeartRateSample: Date?

    public func reading(_ kind: StatKind) -> StatReading {
        readings[kind] ?? StatReading(kind: kind, value: nil, compact: StatReading.missing,
                                      detail: "No data yet")
    }
}

public struct SnapshotBuilder {
    public var heartRateWindowMinutes: Int
    public var usesMetric: Bool
    public var timeZone: TimeZone
    public var locale: Locale

    public init(heartRateWindowMinutes: Int, usesMetric: Bool = true,
                timeZone: TimeZone = .current, locale: Locale = .current) {
        self.heartRateWindowMinutes = heartRateWindowMinutes
        self.usesMetric = usesMetric
        self.timeZone = timeZone
        self.locale = locale
    }

    /// `previousDaily`/`previousHeartRate` are yesterday's records. They are used only for the
    /// continuous measures: Body Battery until today has its own value, and recent heart rate
    /// whose window can span midnight (its samples are merged by time). Day totals never fall back.
    public func build(day: String, daily: JSONObject?, heartRate: JSONObject?, sleep: JSONObject?,
                      now: Date, previousDaily: JSONObject? = nil,
                      previousHeartRate: JSONObject? = nil) -> Snapshot {
        var readings: [StatKind: StatReading] = [:]
        let d = daily ?? [:]
        func put(_ kind: StatKind, _ value: Double?, _ compact: (Double) -> String,
                 _ detail: (Double) -> String, missing: String = "No data yet today") {
            readings[kind] = StatReading(
                kind: kind, value: value, compact: value.map(compact) ?? StatReading.missing,
                detail: value.map(detail) ?? missing)
        }

        let steps = number(d["totalSteps"])
        let stepGoal = number(d["dailyStepGoal"], minimum: 1)
        put(.steps, steps, integer) { value in
            guard let stepGoal else { return integer(value) }
            return "\(integer(value)) of \(integer(stepGoal)) goal (\(integer(100 * value / stepGoal))%)"
        }

        let hr = heartRateAverage(heartRate, previous: previousHeartRate, now: now)
        let hrFromYesterday = hr.endsYesterday
        put(.heartRate, hr.average.map { $0.rounded() }, integer, { value in
            var text = "\(integer(value)) bpm avg, \(heartRateWindowMinutes) min"
            if let end = hr.end { text += " to \(clock(end))" + (hrFromYesterday ? " yesterday" : "") }
            if let latest = hr.latest { text += " · latest \(integer(latest))" }
            return text
        }, missing: "No heart-rate readings yet")

        let todayBattery = number(d["bodyBatteryMostRecentValue"], maximum: 100)
        let yesterdayBattery = number(previousDaily?["bodyBatteryMostRecentValue"], maximum: 100)
        put(.bodyBattery, todayBattery ?? yesterdayBattery, integer) { value in
            if todayBattery == nil { return "\(integer(value)) at last reading yesterday" }
            var parts = ["\(integer(value)) now"]
            if let high = number(d["bodyBatteryHighestValue"], maximum: 100) {
                parts.append("high \(integer(high))")
            }
            if let low = number(d["bodyBatteryLowestValue"], maximum: 100) {
                parts.append("low \(integer(low))")
            }
            return parts.joined(separator: " · ")
        }

        let overall = (sleep?["sleepScores"] as? JSONObject)?["overall"] as? JSONObject
        let score = number(overall?["value"], maximum: 100)
        put(.sleepScore, score, integer, { value in
            var parts = [integer(value)]
            if let label = overall?["qualifierKey"] as? String { parts[0] += " (\(title(label)))" }
            if let seconds = number(sleep?["sleepTimeSeconds"], minimum: 1) {
                parts.append(duration(seconds) + " asleep")
            }
            return parts.joined(separator: " · ")
        }, missing: "No score for last night yet")

        let resting = number(d["restingHeartRate"], minimum: 1)
        put(.restingHeartRate, resting, integer) { value in
            var text = "\(integer(value)) bpm"
            if let week = number(d["lastSevenDaysAvgRestingHeartRate"], minimum: 1) {
                text += " · 7-day avg \(integer(week))"
            }
            return text
        }

        // Garmin uses negative markers when it has too little data for a stress value.
        let stress = number(d["averageStressLevel"], maximum: 100)
        put(.stress, stress, integer) { value in
            var parts = ["\(integer(value)) avg"]
            if let peak = number(d["maxStressLevel"], maximum: 100) { parts.append("max \(integer(peak))") }
            if let label = d["stressQualifier"] as? String, label != "UNKNOWN" { parts.append(title(label)) }
            return parts.joined(separator: " · ")
        }

        let moderate = number(d["moderateIntensityMinutes"])
        let vigorous = number(d["vigorousIntensityMinutes"])
        // Both parts are needed; a missing component is not zero minutes.
        var intensity: Double?
        if let moderate, let vigorous { intensity = moderate + 2 * vigorous }
        put(.intensityMinutes, intensity, integer) { value in
            "\(integer(value)) today (moderate \(integer(moderate ?? 0)), vigorous \(integer(vigorous ?? 0)) ×2)"
        }

        let calories = number(d["activeKilocalories"])
        put(.activeCalories, calories, integer) { value in
            var text = "\(integer(value)) active kcal"
            if let total = number(d["totalKilocalories"]) { text += " · \(integer(total)) total" }
            return text
        }

        let floors = number(d["floorsAscended"])
        put(.floors, floors, { integer($0.rounded(.down)) }) { value in
            var text = "\(integer(value.rounded(.down))) up"
            if let goal = number(d["userFloorsAscendedGoal"], minimum: 1) { text += " of \(integer(goal)) goal" }
            return text
        }

        let meters = number(d["totalDistanceMeters"])
        put(.distance, meters, distance, distance)

        return Snapshot(day: day, builtAt: now, readings: readings, latestHeartRateSample: hr.end)
    }

    public func needsPreviousDay(_ snapshot: Snapshot) -> Bool {
        guard let end = snapshot.latestHeartRateSample else { return false }
        let start = end.addingTimeInterval(-Double(heartRateWindowMinutes) * 60)
        return calendarDay(start, timeZone: timeZone) < snapshot.day
    }

    struct HeartRateWindow {
        var average: Double?
        var latest: Double?
        var end: Date?
        /// The newest sample is yesterday's (today has none yet).
        var endsYesterday = false
    }

    static func samples(_ payload: JSONObject?) -> [(Date, Double)] {
        (payload?["heartRateValues"] as? [Any] ?? []).compactMap { row in
            guard let pair = row as? [Any], pair.count > 1,
                  let ms = number(pair[0], minimum: 1), let bpm = number(pair[1], minimum: 1, maximum: 300)
            else { return nil }
            return (Date(timeIntervalSince1970: ms / 1000), bpm)
        }
    }

    /// Average of valid samples in the window ending at the newest sample (not at "now"):
    /// Garmin only has readings up to the watch's last upload. Yesterday's samples count
    /// where the window reaches back past midnight.
    func heartRateAverage(_ payload: JSONObject?, previous: JSONObject? = nil, now: Date) -> HeartRateWindow {
        let skew: TimeInterval = 5 * 60
        let cutoff = now.addingTimeInterval(skew)
        let today = Self.samples(payload).filter { $0.0 <= cutoff }
        let all = today + Self.samples(previous).filter { $0.0 <= cutoff }
        guard let last = all.max(by: { $0.0 < $1.0 }) else { return HeartRateWindow() }
        let start = last.0.addingTimeInterval(-Double(heartRateWindowMinutes) * 60)
        // Each timestamp once, even if both days' records include it.
        var seen = Set<Date>()
        let window = all.filter { $0.0 > start && seen.insert($0.0).inserted }.map(\.1)
        return HeartRateWindow(average: window.reduce(0, +) / Double(window.count),
                               latest: last.1, end: last.0,
                               endsYesterday: !today.contains { $0.0 == last.0 })
    }

    func integer(_ value: Double) -> String {
        let f = NumberFormatter()
        f.locale = locale
        f.numberStyle = .decimal
        f.maximumFractionDigits = 0
        return f.string(from: NSNumber(value: value.rounded())) ?? String(Int(value.rounded()))
    }

    func distance(_ meters: Double) -> String {
        let value = usesMetric ? meters / 1000 : meters / 1609.344
        let f = NumberFormatter()
        f.locale = locale
        f.minimumFractionDigits = 1
        f.maximumFractionDigits = 1
        return (f.string(from: NSNumber(value: value)) ?? String(value)) + (usesMetric ? " km" : " mi")
    }

    func clock(_ date: Date) -> String {
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = timeZone
        f.dateStyle = .none
        f.timeStyle = .short
        return f.string(from: date)
    }

    func duration(_ seconds: Double) -> String {
        let minutes = Int((seconds / 60).rounded())
        return "\(minutes / 60)h \(String(format: "%02d", minutes % 60))m"
    }

    func title(_ key: String) -> String {
        key.replacingOccurrences(of: "_", with: " ").lowercased().capitalized
    }
}

/// Calendar date in the given zone, formatted like Garmin's `calendarDate`.
public func calendarDay(_ date: Date, timeZone: TimeZone = .current) -> String {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = timeZone
    f.dateFormat = "yyyy-MM-dd"
    return f.string(from: date)
}

func gregorian(_ timeZone: TimeZone) -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    return calendar
}

/// Start of a `YYYY-MM-DD` calendar day in the zone (calendar arithmetic, so DST-safe).
public func startOfDay(_ day: String, timeZone: TimeZone = .current) -> Date? {
    let parts = day.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3,
          let start = gregorian(timeZone).date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])),
          calendarDay(start, timeZone: timeZone) == day  // reject e.g. 2026-13-40 instead of rolling over
    else { return nil }
    return start
}

/// The calendar day before `day`.
public func previousDay(_ day: String, timeZone: TimeZone = .current) -> String? {
    guard let start = startOfDay(day, timeZone: timeZone),
          let earlier = gregorian(timeZone).date(byAdding: .day, value: -1, to: start) else { return nil }
    return calendarDay(earlier, timeZone: timeZone)
}

/// The last second of `day`.
public func endOfDay(_ day: String, timeZone: TimeZone = .current) -> Date? {
    guard let start = startOfDay(day, timeZone: timeZone),
          let next = gregorian(timeZone).date(byAdding: .day, value: 1, to: start) else { return nil }
    return next.addingTimeInterval(-1)
}

/// Text for the status item, in the order the stats are declared.
public func barSegments(_ snapshot: Snapshot?, stats: [StatKind]) -> [(StatKind, String)] {
    stats.map { ($0, snapshot?.reading($0).compact ?? StatReading.missing) }
}
