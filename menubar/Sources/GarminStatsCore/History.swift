import CryptoKit
import Foundation

/// The few numbers kept per past day for baselines (not raw responses).
/// Values follow the same validation as today's readings; `nil` is missing, never zero.
public struct DayMetrics: Codable, Equatable, Sendable {
    public var steps: Double?
    public var restingHeartRate: Double?
    public var stress: Double?
    public var bodyBatteryHigh: Double?
    public var intensityMinutes: Double?
    public var activeCalories: Double?
    public var floors: Double?
    public var distanceMeters: Double?
    public var sleepScore: Double?

    public init() {}

    public init(daily: JSONObject?, sleep: JSONObject?) {
        let d = daily ?? [:]
        steps = number(d["totalSteps"])
        restingHeartRate = number(d["restingHeartRate"], minimum: 1)
        stress = number(d["averageStressLevel"], maximum: 100)
        bodyBatteryHigh = number(d["bodyBatteryHighestValue"], maximum: 100)
        if let moderate = number(d["moderateIntensityMinutes"]),
           let vigorous = number(d["vigorousIntensityMinutes"]) {
            intensityMinutes = moderate + 2 * vigorous
        }
        activeCalories = number(d["activeKilocalories"])
        floors = number(d["floorsAscended"]).map { $0.rounded(.down) }
        distanceMeters = number(d["totalDistanceMeters"])
        let overall = (sleep?["sleepScores"] as? JSONObject)?["overall"] as? JSONObject
        sleepScore = number(overall?["value"], maximum: 100)
    }

    /// The value compared for a stat. Body Battery uses the day's high (its morning charge),
    /// because the current value changes through the day. Live heart rate has no daily value.
    public func value(_ kind: StatKind) -> Double? {
        switch kind {
        case .steps: steps
        case .heartRate: nil
        case .bodyBattery: bodyBatteryHigh
        case .sleepScore: sleepScore
        case .restingHeartRate: restingHeartRate
        case .stress: stress
        case .intensityMinutes: intensityMinutes
        case .activeCalories: activeCalories
        case .floors: floors
        case .distance: distanceMeters
        }
    }
}

public struct HistoryDay: Codable, Equatable, Sendable {
    public var fetched: Date
    public var metrics: DayMetrics
    // Separate from the rolling heart-rate stat, which has no daily baseline.
    public var averageHeartRate: Double?
    var heartRateFetched: Date?

    public func isComplete(day: String, timeZone: TimeZone) -> Bool {
        guard let end = endOfDay(day, timeZone: timeZone) else { return false }
        return fetched > end
    }

    static func average(_ payload: JSONObject?, day: String, timeZone: TimeZone) -> Double? {
        guard let start = startOfDay(day, timeZone: timeZone),
              let interval = gregorian(timeZone).dateInterval(of: .day, for: start) else { return nil }
        var seen = Set<Date>()
        let values = SnapshotBuilder.samples(payload).filter {
            $0.0 >= interval.start && $0.0 < interval.end && seen.insert($0.0).inserted
        }.map(\.1)
        return values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
    }
}

/// Private on-disk cache of past days, so history is fetched once rather than daily.
public struct HistoryStore: Sendable {
    public static let defaultURL = FileManager.default
        .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Garmin Stats/history.json")

    public let url: URL

    public init(url: URL = HistoryStore.defaultURL) { self.url = url }

    struct File: Codable {
        var version = 1
        /// Which key the days were fetched with (a one-way tag, see `HistoryService.owner(of:)`).
        var owner: String?
        var days: [String: HistoryDay]
    }

    public func load() -> (owner: String?, days: [String: HistoryDay]) {
        guard let data = try? Data(contentsOf: url) else { return (nil, [:]) }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let file = try? decoder.decode(File.self, from: data) else { return (nil, [:]) }
        return (file.owner, file.days)
    }

    public func save(_ days: [String: HistoryDay], owner: String?) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(File(owner: owner, days: days))
        let directory = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        // Write privately to a file of our own (the app and `--print` may save at once),
        // then atomically replace.
        let temporary = directory.appendingPathComponent(".history-\(UUID().uuidString).tmp")
        let descriptor = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard descriptor >= 0 else { throw CocoaError(.fileWriteNoPermission) }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        do {
            try handle.write(contentsOf: data)
            try handle.close()
            guard rename(temporary.path, url.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
        } catch {
            unlink(temporary.path)
            throw error
        }
    }

    public func delete() { try? FileManager.default.removeItem(at: url) }
}

/// Personal comparison for one stat, using the same safeguards as the reports:
/// the 28 complete days before today, and at least 7 observations.
public struct Baseline: Equatable, Sendable {
    public static let windowDays = 28
    public static let minimumDays = 7

    public let observations: Int
    public let median: Double?
    /// 10th–90th percentile: "most days".
    public let low: Double?
    public let high: Double?
    /// The previous seven days, oldest first; `nil` where missing or incomplete.
    public let recent: [Double?]

    public var isAvailable: Bool { observations >= Self.minimumDays }

    public enum Position: Equatable, Sendable { case below, within, above }

    public func position(of value: Double?) -> Position? {
        guard isAvailable, let value, let low, let high else { return nil }
        if value < low { return .below }
        if value > high { return .above }
        return .within
    }

    public static func compute(_ kind: StatKind, history: [String: HistoryDay], today: String,
                               timeZone: TimeZone) -> Baseline {
        var days: [String] = []
        var day = today
        for _ in 0..<windowDays {
            guard let earlier = previousDay(day, timeZone: timeZone) else { break }
            days.append(earlier)
            day = earlier
        }
        func complete(_ day: String) -> Double? {
            guard let entry = history[day], entry.isComplete(day: day, timeZone: timeZone) else { return nil }
            return entry.metrics.value(kind)
        }
        let values = days.compactMap(complete).sorted()
        return Baseline(
            observations: values.count,
            median: percentile(values, 0.5),
            low: percentile(values, 0.1),
            high: percentile(values, 0.9),
            recent: days.prefix(7).reversed().map(complete))
    }

    static func percentile(_ sorted: [Double], _ p: Double) -> Double? {
        guard !sorted.isEmpty else { return nil }
        let rank = p * Double(sorted.count - 1)
        let lower = Int(rank.rounded(.down)), upper = Int(rank.rounded(.up))
        return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - Double(lower))
    }
}

/// Unicode block sparkline; missing days are shown as `·`.
public func sparkline(_ values: [Double?]) -> String {
    let blocks = Array("▁▂▃▄▅▆▇█")
    let present = values.compactMap { $0 }
    guard let lo = present.min(), let hi = present.max() else {
        return String(repeating: "·", count: values.count)
    }
    return String(values.map { value -> Character in
        guard let value else { return "·" }
        if hi == lo { return blocks[3] }
        return blocks[Int(((value - lo) / (hi - lo) * Double(blocks.count - 1)).rounded())]
    })
}

/// Fetches past days into the cache: each missing day once, recent days again until final.
public actor HistoryService {
    /// Days this recent can still change after late watch uploads.
    public static let settlingDays = 3
    static let resettleAfter: TimeInterval = 6 * 60 * 60

    private let store: HistoryStore
    private let transport: HTTPTransport
    private let pause: Duration
    private let gate: RateLimitGate
    private let isKeyCurrent: @Sendable (String) -> Bool
    private var client: GarminClient?
    private var clientKey: String?
    /// Tag of the key the cached days belong to.
    private var owner: String?
    private var days: [String: HistoryDay]
    /// Bumped by `reset()`; an update started earlier stops at its next suspension point.
    private var generation = 0
    private var runningGeneration: Int?
    public private(set) var retryAt: Date?

    /// `isKeyCurrent` re-checks the saved key before anything is written, so a key removed or
    /// replaced from another process (`--delete-key`, `--set-key`) mid-update is not written back.
    public init(store: HistoryStore = HistoryStore(), transport: HTTPTransport = URLSessionTransport(),
                pause: Duration = .milliseconds(1500), gate: RateLimitGate = RateLimitGate(),
                isKeyCurrent: @escaping @Sendable (String) -> Bool = { _ in true }) {
        self.store = store
        self.transport = transport
        self.pause = pause
        self.gate = gate
        self.isKeyCurrent = isKeyCurrent
        (owner, days) = store.load()
    }

    /// One-way tag tying the cache to a key, so another account's days are never used
    /// (also when the key was changed from the command line). The key cannot be recovered from it.
    public static func owner(of key: String) -> String {
        let digest = SHA256.hash(data: Data("garmin-stats-history:\(key)".utf8))
        return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    /// Cached days fetched with this key; empty for any other key or none.
    public func history(key: String?) -> [String: HistoryDay] {
        guard let key, owner == Self.owner(of: key) else { return [:] }
        return days
    }

    /// Days in the baseline window that need fetching, newest first.
    public static func due(_ days: [String: HistoryDay], today: String, now: Date,
                           timeZone: TimeZone) -> [String] {
        var result: [String] = []
        var day = today
        for index in 0..<Baseline.windowDays {
            guard let earlier = previousDay(day, timeZone: timeZone) else { break }
            day = earlier
            guard let entry = days[day], let end = endOfDay(day, timeZone: timeZone) else {
                result.append(day)
                continue
            }
            let partial = entry.fetched <= end
            // Late watch uploads can still change recent days; a fetch a day after the end is final.
            let settling = index < settlingDays && entry.fetched < end.addingTimeInterval(24 * 60 * 60)
                && now.timeIntervalSince(entry.fetched) >= resettleAfter
            if partial || settling { result.append(day) }
        }
        return result
    }

    /// Fetches due days slowly (one request at a time with a pause). Stops at the first error;
    /// a 429 sets `retryAt`. Returns true when anything changed.
    @discardableResult
    public func update(key: String?, today: String, now: Date = Date(),
                       timeZone: TimeZone = .current,
                       onYesterday: (@Sendable (String, HistoryDay) async -> Void)? = nil) async -> Bool {
        guard let key, runningGeneration != generation else { return false }
        let tag = Self.owner(of: key)
        if owner != tag {
            // Another account's cache (or an untagged one): drop it before fetching.
            if owner != nil || !days.isEmpty { store.delete() }
            days = [:]
            owner = tag
            retryAt = nil
        }
        let started = generation
        runningGeneration = started
        defer { if runningGeneration == started { runningGeneration = nil } }
        // Claimed before this suspension point, so a second update can't start meanwhile.
        if await gate.remaining() != nil { return false }
        guard generation == started else { return false }
        if clientKey != key {
            client = GarminClient(key: key, transport: transport, gate: gate)
            clientKey = key
        }
        guard let client else { return false }
        var changed = false
        // Only the app asks for yesterday's HR. Upgrade existing caches without
        // fetching summaries again or backfilling an entire month of HR samples.
        let yesterday = previousDay(today, timeZone: timeZone)
        let summaries = Self.due(days, today: today, now: now, timeZone: timeZone)
        var pending = summaries
        var needsHR = false
        if onYesterday != nil, let yesterday, let end = endOfDay(yesterday, timeZone: timeZone), now > end {
            needsHR = days[yesterday]?.heartRateFetched.map {
                $0 <= end || now.timeIntervalSince($0) >= Self.resettleAfter
            } ?? true
            if needsHR, pending.first != yesterday { pending.insert(yesterday, at: 0) }
        }
        for day in pending {
            do {
                if summaries.contains(day) {
                    let daily = try await client.read(.daily, day: day)
                    guard generation == started else { return false }
                    try await Task.sleep(for: pause)
                    guard generation == started else { return false }
                    let sleep = try await client.read(.sleep, day: day)
                    guard generation == started else { return false }
                    let metrics = DayMetrics(daily: parseObject(daily), sleep: parseObject(sleep))
                    days[day] = HistoryDay(fetched: now, metrics: metrics,
                                           averageHeartRate: days[day]?.averageHeartRate,
                                           heartRateFetched: days[day]?.heartRateFetched)
                    changed = true
                }
                if day == yesterday, let onYesterday {
                    if needsHR {
                        if summaries.contains(day) { try await Task.sleep(for: pause) }
                        guard generation == started else { return false }
                        do {
                            let data = try await client.read(.heartRate, day: day)
                            guard generation == started else { return false }
                            days[day]?.averageHeartRate = HistoryDay.average(parseObject(data), day: day, timeZone: timeZone)
                            days[day]?.heartRateFetched = now
                            changed = true
                        } catch let error as GarminError {
                            // The summary is still useful when the optional average fails.
                            switch error {
                            case .network, .http, .invalidResponse: break
                            default: throw error
                            }
                        }
                    }
                    guard generation == started else { return false }
                    if let entry = days[day] {
                        guard isKeyCurrent(key) else { reset(); return false }
                        await onYesterday(day, entry)
                    }
                }
                try await Task.sleep(for: pause)
                guard generation == started else { return false }
            } catch GarminError.rateLimited {
                guard generation == started else { return false }
                // The shared gate holds the deadline, counted from when Garmin answered.
                retryAt = await gate.deadline
                break
            } catch {
                break
            }
        }
        guard generation == started else { return false }
        // Keep only the window plus a little margin.
        if let oldest = (0..<(Baseline.windowDays + 7)).reduce(Optional(today), { day, _ in
            day.flatMap { previousDay($0, timeZone: timeZone) }
        }) {
            days = days.filter { $0.key >= oldest }
        }
        guard isKeyCurrent(key) else {
            // The key was removed or replaced elsewhere while fetching: keep nothing.
            reset()
            return false
        }
        if changed { try? store.save(days, owner: owner) }
        return changed
    }

    /// Forgets everything, e.g. when the key is replaced or removed. An update in progress
    /// discards what it fetched.
    public func reset() {
        generation += 1
        runningGeneration = nil
        days = [:]
        owner = nil
        client = nil
        clientKey = nil
        retryAt = nil
        store.delete()
    }
}

public extension StatKind {
    /// Stats whose value is settled early in the day (so comparing today is fair) and can
    /// be flagged in the menu bar. Day totals such as steps are still accumulating.
    var settlesEarly: Bool { self == .restingHeartRate || self == .sleepScore }
}

public extension SnapshotBuilder {
    /// Second menu line for a stat: personal usual value, typical range and 7-day trend.
    func baselineText(_ kind: StatKind, _ baseline: Baseline?) -> String? {
        guard kind != .heartRate, let baseline else { return nil }
        let trend = "7 d " + sparkline(baseline.recent)
        guard baseline.isAvailable, let median = baseline.median, let low = baseline.low,
              let high = baseline.high else {
            return "Building baseline (\(baseline.observations) of \(Baseline.minimumDays) days) · \(trend)"
        }
        let format: (Double) -> String = kind == .distance ? distance : integer
        var text = "Usual \(format(median))"
        switch kind {
        case .steps, .activeCalories, .intensityMinutes, .floors, .distance: text += " per full day"
        case .bodyBattery: text = "Usual daily high \(format(median))"
        case .stress: text += " (full-day average)"
        default: break
        }
        return text + " · most days \(format(low))–\(format(high)) · \(trend)"
    }
}

/// Arrow shown after a menu bar value outside the personal 10th–90th percentile range.
public func unusualMarker(_ kind: StatKind, value: Double?, baseline: Baseline?) -> String {
    guard kind.settlesEarly else { return "" }
    switch baseline?.position(of: value) {
    case .above: return "↑"
    case .below: return "↓"
    default: return ""
    }
}
