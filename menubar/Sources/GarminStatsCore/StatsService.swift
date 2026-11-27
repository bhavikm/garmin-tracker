import Foundation

/// What the menu shows: the latest successful snapshot plus the outcome of the last attempt.
public struct ServiceState: Sendable {
    public var snapshot: Snapshot?
    public var lastSuccess: Date?
    public var lastAttempt: Date?
    public var error: GarminError?
    public var retryAt: Date?

    public init() {}
}

/// Fetches today's records and turns them into a snapshot, with simple request budgeting:
/// daily summary and heart rate every refresh, sleep at most hourly, and a pause after 429.
public actor StatsService {
    public static let sleepInterval: TimeInterval = 60 * 60

    private var client: GarminClient?
    private var clientKey: String?
    private let transport: HTTPTransport
    private let gate: RateLimitGate
    private var state = ServiceState()
    private var sleepCache: (day: String, fetched: Date, data: Data?)?
    private var previousCache: (day: String, fetched: Date, daily: Data?, heartRate: Data?)?
    private var lastRaw: (day: String, daily: Data?, heartRate: Data?, sleep: Data?, at: Date,
                          previousDaily: Data?, previousHeartRate: Data?)?
    /// Bumped by `reset()`; a refresh started under an older generation discards its results.
    private var generation = 0
    private var runningGeneration: Int?

    public init(transport: HTTPTransport = URLSessionTransport(), gate: RateLimitGate = RateLimitGate()) {
        self.transport = transport
        self.gate = gate
    }

    public func current() -> ServiceState { state }

    /// Drops cached data, e.g. after the key changes or is removed.
    public func reset() {
        generation += 1
        runningGeneration = nil
        client = nil
        clientKey = nil
        sleepCache = nil
        previousCache = nil
        lastRaw = nil
        state = ServiceState()
    }

    public func refresh(key: String?, builder: SnapshotBuilder, now: Date = Date(),
                        force: Bool = false) async -> ServiceState {
        guard let key else {
            reset()
            state.error = .missingKey
            return state
        }
        let day = calendarDay(now, timeZone: builder.timeZone)
        // An earlier day's totals are never today's values, even while backing off.
        if let snapshot = state.snapshot, snapshot.day != day {
            state.snapshot = nil
            lastRaw = nil
        }
        if clientKey != key {
            reset()
            client = GarminClient(key: key, transport: transport, gate: gate)
            clientKey = key
        }
        if runningGeneration == generation { return state }
        if !force, let retryAt = state.retryAt, retryAt > now { return state }
        guard let client else { return state }
        let started = generation
        runningGeneration = started
        defer { if runningGeneration == started { runningGeneration = nil } }
        state.lastAttempt = now

        do {
            // Required: today's summary and heart rate. Await both so a 429 is never masked.
            async let dailyResult = Self.capture { try await client.read(.daily, day: day) }
            async let heartRateResult = Self.capture { try await client.read(.heartRate, day: day) }
            let (dailyData, heartRateData) = try Self.both(await dailyResult, await heartRateResult)

            // Optional: sleep (hourly) and yesterday's continuous measures. Their failures keep
            // today's values; only a rate limit is recorded.
            var limit: TimeInterval?
            var newSleep = sleepCache
            let sleepDue = sleepCache.map {
                $0.day != day || now.timeIntervalSince($0.fetched) >= Self.sleepInterval
                    // No score yet (no record, or a record still being scored): try sooner.
                    || (!Self.hasSleepScore($0.data) && now.timeIntervalSince($0.fetched) >= 15 * 60)
            } ?? true
            if sleepDue {
                switch await Self.capture({ try await client.read(.sleep, day: day) }) {
                case .success(let data): newSleep = (day, now, data)
                case .failure(let error): limit = Self.rateLimit(error)
                }
            }

            var previous: (daily: Data?, heartRate: Data?) = (nil, nil)
            var newPrevious = previousCache
            let probe = builder.build(day: day, daily: parseObject(dailyData),
                                      heartRate: parseObject(heartRateData), sleep: nil, now: now)
            // Shortly after midnight the heart-rate window also reaches back into yesterday.
            let windowStart = now.addingTimeInterval(-Double(builder.heartRateWindowMinutes) * 60)
            let windowCrossesMidnight = calendarDay(windowStart, timeZone: builder.timeZone) != day
            if probe.reading(.heartRate).value == nil || probe.reading(.bodyBattery).value == nil
                || windowCrossesMidnight,
               let yesterday = previousDay(day, timeZone: builder.timeZone) {
                if let cache = previousCache, cache.day == yesterday,
                   now.timeIntervalSince(cache.fetched) < Self.sleepInterval {
                    previous = (cache.daily, cache.heartRate)
                } else {
                    async let pd = Self.capture { try await client.read(.daily, day: yesterday) }
                    async let ph = Self.capture { try await client.read(.heartRate, day: yesterday) }
                    do {
                        previous = try Self.both(await pd, await ph)
                        newPrevious = (yesterday, now, previous.daily, previous.heartRate)
                    } catch {
                        if let wait = Self.rateLimit(error) { limit = max(limit ?? 0, wait) }
                    }
                }
            }

            guard started == generation else { return state } // key changed meanwhile
            sleepCache = newSleep
            previousCache = newPrevious
            let sleepData = sleepCache?.day == day ? sleepCache?.data : nil
            lastRaw = (day, dailyData, heartRateData, sleepData, now, previous.daily, previous.heartRate)
            state.snapshot = build(builder)
            state.lastSuccess = now
            state.error = limit.map { .rateLimited(retryAfter: $0) }
            state.retryAt = limit.map { now.addingTimeInterval($0) }
        } catch {
            guard started == generation else { return state }
            fail(error as? GarminError ?? .network, now: now, day: day)
        }
        // The shared deadline was set when the 429 arrived (possibly by the history fetch).
        if case .rateLimited? = state.error, let deadline = await gate.deadline {
            state.retryAt = deadline
        }
        return state
    }

    static func hasSleepScore(_ data: Data?) -> Bool {
        let overall = (parseObject(data)?["sleepScores"] as? JSONObject)?["overall"] as? JSONObject
        return number(overall?["value"], maximum: 100) != nil
    }

    private static func capture(_ work: @Sendable () async throws -> Data?) async -> Result<Data?, Error> {
        do { return .success(try await work()) } catch { return .failure(error) }
    }

    /// Both values, or the most important error: the longest rate limit, else the first failure.
    private static func both(_ a: Result<Data?, Error>, _ b: Result<Data?, Error>) throws -> (Data?, Data?) {
        let errors = [a, b].compactMap { result -> Error? in
            if case .failure(let error) = result { return error }
            return nil
        }
        if let wait = errors.compactMap(rateLimit).max() { throw GarminError.rateLimited(retryAfter: wait) }
        if let first = errors.first { throw first }
        return (try a.get(), try b.get())
    }

    private static func rateLimit(_ error: Error) -> TimeInterval? {
        if case .rateLimited(let wait)? = error as? GarminError { return wait }
        return nil
    }

    private func fail(_ error: GarminError, now: Date, day: String) {
        state.error = error
        if case .rateLimited(let wait) = error { state.retryAt = now.addingTimeInterval(wait) }
        if case .unauthorized = error { state.retryAt = now.addingTimeInterval(60 * 60) }
        if state.snapshot?.day != day {
            state.snapshot = nil
            lastRaw = nil
        }
    }

    /// Recomputes the snapshot from the last data when only display preferences changed.
    public func rebuild(builder: SnapshotBuilder) -> ServiceState {
        if lastRaw != nil { state.snapshot = build(builder) }
        return state
    }

    private func build(_ builder: SnapshotBuilder) -> Snapshot? {
        guard let raw = lastRaw else { return nil }
        return builder.build(day: raw.day, daily: parseObject(raw.daily),
                             heartRate: parseObject(raw.heartRate), sleep: parseObject(raw.sleep),
                             now: raw.at, previousDaily: parseObject(raw.previousDaily),
                             previousHeartRate: parseObject(raw.previousHeartRate))
    }
}
