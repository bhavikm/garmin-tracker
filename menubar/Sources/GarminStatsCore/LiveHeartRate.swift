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
    /// A connected sensor that has sent nothing for this long has lost signal.
    public static let staleAfter: TimeInterval = 15
    /// End the session if the signal stays lost this long.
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
        // Data is flowing even if this reading is unusable (e.g. watch not worn).
        if phase != .streaming { move(.streaming, at: now) }
    }

    public mutating func lostConnection(at now: Date) {
        guard isActive, phase != .searching else { return }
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
        } else if phase == .searching || phase == .connecting,
                  latestAt == nil, now.timeIntervalSince(startedAt) >= Self.searchTimeout {
            end(.notFound, at: now)
        } else if phase == .signalLost, now.timeIntervalSince(phaseSince) >= Self.reconnectTimeout {
            end(.signalLost, at: now)
        } else if phase == .streaming, latestAt.map({ now.timeIntervalSince($0) >= Self.staleAfter }) ?? true {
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
        case .connecting: return "Live heart rate: connecting\(source)…" + until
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
