import Foundation

/// One Bluetooth Heart Rate Measurement (GATT characteristic 0x2A37).
public struct HeartRateSample: Equatable, Sendable {
    public let bpm: Int
    /// `nil` when the sensor does not report skin contact.
    public let contact: Bool?
    /// Beat-to-beat intervals in seconds, when supplied.
    public let rrIntervals: [Double]

    public init(bpm: Int, contact: Bool?, rrIntervals: [Double] = []) {
        self.bpm = bpm
        self.contact = contact
        self.rrIntervals = rrIntervals
    }

    /// Plausible, worn readings only; 0 bpm or "no contact" means no measurement.
    public var isUsable: Bool { (25...250).contains(bpm) && contact != false }
}

public enum HeartRateMeasurement {
    /// Parses the standard Bluetooth SIG Heart Rate Measurement format.
    public static func parse(_ data: Data) -> HeartRateSample? {
        let bytes = [UInt8](data)
        guard let flags = bytes.first else { return nil }
        var index = 1
        let bpm: Int
        if flags & 0x01 != 0 {
            guard bytes.count >= index + 2 else { return nil }
            bpm = Int(bytes[index]) | Int(bytes[index + 1]) << 8
            index += 2
        } else {
            guard bytes.count >= index + 1 else { return nil }
            bpm = Int(bytes[index])
            index += 1
        }
        let contact: Bool? = flags & 0x04 != 0 ? flags & 0x02 != 0 : nil
        if flags & 0x08 != 0 { index += 2 } // energy expended, unused
        var intervals: [Double] = []
        if flags & 0x10 != 0 {
            while index + 1 < bytes.count {
                intervals.append(Double(Int(bytes[index]) | Int(bytes[index + 1]) << 8) / 1024)
                index += 2
            }
        }
        return HeartRateSample(bpm: bpm, contact: contact, rrIntervals: intervals)
    }
}

/// A time-limited live heart-rate session from a broadcasting watch or strap.
/// Pure state: the Bluetooth layer reports events and the app calls `tick` every second.
public struct LiveHeartRateSession: Equatable, Sendable {
    public static let durations = [15, 30, 60, 120]
    /// Give up if no broadcasting sensor is found within this time.
    public static let searchTimeout: TimeInterval = 60
    /// A found watch can take most of a minute to accept the connection (seen with a fēnix 6
    /// right after another connection was released), so connecting gets its own, longer limit.
    public static let connectTimeout: TimeInterval = 120
    /// A connected sensor that has sent nothing for this long has lost signal.
    public static let staleAfter: TimeInterval = 15
    /// End the session if the signal stays lost this long (counted from when it was first
    /// lost, however many reconnection attempts happen meanwhile).
    public static let reconnectTimeout: TimeInterval = 120

    public enum Phase: Equatable, Sendable {
        case searching, connecting, streaming, signalLost
        case ended(EndReason)
    }

    public enum EndReason: String, Equatable, Sendable {
        case finished, stopped, notFound, signalLost, bluetoothOff, bluetoothDenied, unsupported

        public var message: String {
            switch self {
            case .finished: "Session finished"
            case .stopped: "Stopped"
            case .notFound: "No broadcasting watch found. Turn on Broadcast Heart Rate on the watch."
            case .signalLost: "Lost the watch's broadcast"
            case .bluetoothOff: "Bluetooth is off"
            case .bluetoothDenied: "Bluetooth access is not allowed (System Settings → Privacy & Security → Bluetooth)"
            case .unsupported: "This Mac doesn't support Bluetooth LE"
            }
        }
    }

    public let startedAt: Date
    public let endsAt: Date
    public private(set) var phase: Phase = .searching
    public private(set) var phaseSince: Date
    public private(set) var deviceName: String?
    public private(set) var latest: HeartRateSample?
    public private(set) var latestAt: Date?
    public private(set) var endedAt: Date?
    /// When readings stopped, until they resume; one deadline for all reconnection attempts.
    public private(set) var lostSince: Date?
    /// Usable readings of this session, in memory only (never saved).
    public private(set) var points: [LivePoint] = []

    public init(start: Date, minutes: Int) {
        startedAt = start
        endsAt = start.addingTimeInterval(TimeInterval(minutes * 60))
        phaseSince = start
    }

    public var isActive: Bool {
        if case .ended = phase { return false }
        return true
    }

    public var endReason: EndReason? {
        if case .ended(let reason) = phase { return reason }
        return nil
    }

    public mutating func found(name: String?, at now: Date) {
        guard isActive else { return }
        deviceName = name ?? deviceName
        if phase == .searching || phase == .signalLost { move(.connecting, at: now) }
    }

    public mutating func receive(_ sample: HeartRateSample, at now: Date) {
        guard isActive else { return }
        latest = sample
        latestAt = now
        lostSince = nil
        if sample.isUsable { points.append(LivePoint(at: now, bpm: sample.bpm)) }
        // Data is flowing even if this reading is unusable (e.g. watch not worn).
        if phase != .streaming { move(.streaming, at: now) }
    }

    public mutating func lostConnection(at now: Date) {
        guard isActive, phase != .searching else { return }
        if latestAt != nil, lostSince == nil { lostSince = now }
        move(phase == .connecting && latestAt == nil ? .searching : .signalLost, at: now)
    }

    public mutating func end(_ reason: EndReason, at now: Date) {
        guard isActive else { return }
        endedAt = now
        move(.ended(reason), at: now)
    }

    /// Applies time-based transitions. Returns true when the phase changed.
    @discardableResult
    public mutating func tick(now: Date) -> Bool {
        guard isActive else { return false }
        let before = phase
        if now >= endsAt {
            end(.finished, at: now)
        } else if phase == .searching, latestAt == nil,
                  now.timeIntervalSince(phaseSince) >= Self.searchTimeout {
            end(.notFound, at: now)
        } else if let lostSince, phase == .signalLost || phase == .connecting,
                  now.timeIntervalSince(lostSince) >= Self.reconnectTimeout {
            end(.signalLost, at: now)
        } else if phase == .connecting, latestAt == nil,
                  now.timeIntervalSince(phaseSince) >= Self.connectTimeout {
            end(.notFound, at: now)
        } else if phase == .streaming, latestAt.map({ now.timeIntervalSince($0) >= Self.staleAfter }) ?? true {
            lostSince = latestAt ?? now
            move(.signalLost, at: now)
        }
        return phase != before
    }

    private func hasFreshSample(_ now: Date) -> Bool {
        guard let latest, let latestAt, latest.isUsable else { return false }
        return now.timeIntervalSince(latestAt) < Self.staleAfter
    }

    /// Current live reading, or nil when there is no fresh, worn measurement.
    public func liveBPM(now: Date) -> Int? {
        phase == .streaming && hasFreshSample(now) ? latest?.bpm : nil
    }

    /// Menu bar text for the live heart segment.
    public func barText(now: Date) -> String {
        if let bpm = liveBPM(now: now) { return String(bpm) }
        return phase == .searching || phase == .connecting ? "…" : StatReading.missing
    }

    /// One-line menu status, using `clock` to format times.
    public func statusText(now: Date, clock: (Date) -> String) -> String {
        let source = deviceName.map { " from \($0)" } ?? ""
        let until = " · until \(clock(endsAt))"
        switch phase {
        case .searching: return "Live heart rate: looking for a broadcasting watch…" + until
        case .connecting: return "Live heart rate: connecting\(source) (can take a minute)…" + until
        case .streaming:
            if let bpm = liveBPM(now: now) { return "Live heart rate: \(bpm) bpm\(source)" + until }
            return "Live heart rate: no reading (is the watch worn?)" + until
        case .signalLost: return "Live heart rate: signal lost, reconnecting…" + until
        case .ended(let reason):
            let at = endedAt.map { " at \(clock($0))" } ?? ""
            return "Live heart rate ended\(at): \(reason.message)"
        }
    }

    private mutating func move(_ next: Phase, at now: Date) {
        phase = next
        phaseSince = now
    }
}

public extension LiveHeartRateSession {
    /// How long the floating window stays up after a session ends, showing its summary.
    static let floatingLinger: TimeInterval = 60

    /// Whether the floating window should be visible: during the session and briefly after.
    func showsFloating(now: Date) -> Bool {
        if isActive { return true }
        guard let endedAt else { return false }
        return now.timeIntervalSince(endedAt) < Self.floatingLinger
    }

    /// The small line under the large number in the floating window (empty while streaming
    /// without a max heart rate).
    func floatingDetail(now: Date, maxHeartRate: Int?) -> String {
        switch phase {
        case .searching: return "Looking for a broadcasting watch…"
        case .connecting: return "Connecting (can take a minute)…"
        case .signalLost: return "Signal lost, reconnecting…"
        case .streaming:
            guard let bpm = liveBPM(now: now) else { return "No reading (is the watch worn?)" }
            guard let maxHeartRate else { return "" }
            let zone = LiveSummary.zone(bpm, maxHeartRate: maxHeartRate)
            return zone == 0 ? "Below Z1" : "Zone \(zone)"
        case .ended(let reason):
            guard let summary = LiveSummary(points) else { return reason == .finished ? "Session finished" : "Ended" }
            return "Ended · avg \(summary.average) · max \(summary.maximum)"
        }
    }
}

public struct LivePoint: Equatable, Sendable {
    public let at: Date
    public let bpm: Int

    public init(at: Date, bpm: Int) {
        self.at = at
        self.bpm = bpm
    }
}

/// Totals for a live session. Time is credited between consecutive readings, capped so a
/// dropout is not counted as time at the last value.
public struct LiveSummary: Equatable, Sendable {
    public static let maxGap: TimeInterval = 5
    /// Garmin's default zones as % of maximum heart rate: Z1 50–60 … Z5 90–100+.
    public static let zoneFloors = [0.5, 0.6, 0.7, 0.8, 0.9]

    public let first: Date
    public let last: Date
    public let average: Int
    public let minimum: Int
    public let maximum: Int
    public let measuredSeconds: TimeInterval
    /// Seconds below zone 1 (index 0) and in zones 1–5 (indexes 1–5); nil without a max HR.
    public let zoneSeconds: [TimeInterval]?

    public init?(_ points: [LivePoint], maxHeartRate: Int? = nil) {
        guard let firstPoint = points.first, let lastPoint = points.last else { return nil }
        first = firstPoint.at
        last = lastPoint.at
        let values = points.map(\.bpm)
        minimum = values.min()!
        maximum = values.max()!
        var weighted = 0.0, total = 0.0
        var zones = [TimeInterval](repeating: 0, count: 6)
        for (point, next) in zip(points, points.dropFirst()) {
            let span = min(max(next.at.timeIntervalSince(point.at), 0), Self.maxGap)
            weighted += Double(point.bpm) * span
            total += span
            if let maxHeartRate, maxHeartRate > 0 {
                zones[Self.zone(point.bpm, maxHeartRate: maxHeartRate)] += span
            }
        }
        average = total > 0 ? Int((weighted / total).rounded())
            : Int((Double(values.reduce(0, +)) / Double(values.count)).rounded())
        measuredSeconds = total
        zoneSeconds = maxHeartRate.map { _ in zones }
    }

    /// 0 = below zone 1, otherwise the zone number 1–5.
    public static func zone(_ bpm: Int, maxHeartRate: Int) -> Int {
        let fraction = Double(bpm) / Double(maxHeartRate)
        return zoneFloors.lastIndex(where: { fraction >= $0 }).map { $0 + 1 } ?? 0
    }

    public var headline: String { "avg \(average) · min \(minimum) · max \(maximum) bpm" }

    /// "Z1 3m · Z2 8m · …", omitting empty zones; nil without a max heart rate.
    public var zoneText: String? {
        guard let zoneSeconds else { return nil }
        let parts = zoneSeconds.enumerated().compactMap { index, seconds -> String? in
            guard seconds >= 30 else { return nil }
            let minutes = Int((seconds / 60).rounded())
            return (index == 0 ? "below Z1 " : "Z\(index) ") + (minutes > 0 ? "\(minutes)m" : "<1m")
        }
        return parts.isEmpty ? "Zones: under 30 s in any zone" : parts.joined(separator: " · ")
    }
}

public enum ChartLabels {
    /// Vertical centres for the max and min labels: at their values, but pushed apart
    /// symmetrically when closer than `gap`, and kept within `bounds`.
    public static func place(high: Double, low: Double, gap: Double,
                             bounds: ClosedRange<Double>) -> (high: Double, low: Double) {
        guard high - low < gap else { return (high, low) }
        let middle = (high + low) / 2
        var top = middle + gap / 2, bottom = middle - gap / 2
        if top > bounds.upperBound { bottom -= top - bounds.upperBound; top = bounds.upperBound }
        if bottom < bounds.lowerBound { top += bounds.lowerBound - bottom; bottom = bounds.lowerBound }
        return (top, bottom)
    }
}
