import Foundation
import Testing
@testable import GarminStatsCore

/// Scripted transport: each request pops the next response for its path.
final class FakeTransport: HTTPTransport, @unchecked Sendable {
    struct Reply { var status: Int; var body: String; var headers: [String: String] = [:] }
    private let lock = NSLock()
    private var replies: [String: [Reply]]
    private(set) var requests: [URLRequest] = []

    init(_ replies: [String: [Reply]]) { self.replies = replies }

    func count(_ fragment: String) -> Int {
        lock.withLock { requests.filter { $0.url!.absoluteString.contains(fragment) }.count }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let reply: Reply = try lock.withLock {
            requests.append(request)
            let url = request.url!.absoluteString
            // The most specific (longest) matching fragment wins, e.g. a date-specific path.
            guard let key = replies.keys.filter({ url.contains($0) }).max(by: { $0.count < $1.count }),
                  var queue = replies[key],
                  !queue.isEmpty else { throw URLError(.badServerResponse) }
            let next = queue.count > 1 ? queue.removeFirst() : queue[0]
            replies[key] = queue
            return next
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status,
                                       httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        return (Data(reply.body.utf8), response)
    }
}

let tokenPath = "personal-api-key/token"
let day = "2026-11-27"

@Test func exchangesKeyOnceAndSendsBearer() async throws {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: #"{"access_token":"abc.def"}"#)],
        "usersummary": [.init(status: 200, body: #"{"calendarDate":"2026-11-27","totalSteps":5}"#)],
        "dailyHeartRate": [.init(status: 200, body: #"{"heartRateValues":[]}"#)],
    ])
    let client = GarminClient(key: "secret-key", transport: fake)
    async let a = client.read(.daily, day: day)
    async let b = client.read(.heartRate, day: day)
    _ = try await (a, b)
    #expect(fake.count(tokenPath) == 1)
    let token = fake.requests.first { $0.url!.absoluteString.contains(tokenPath) }!
    #expect(token.httpMethod == "POST")
    #expect(token.value(forHTTPHeaderField: "Authorization") == "ApiKey secret-key")
    let data = fake.requests.first { $0.url!.absoluteString.contains("usersummary") }!
    #expect(data.value(forHTTPHeaderField: "Authorization") == "Bearer abc.def")
    #expect(data.url!.absoluteString
        == "https://personal.connectapi.garmin.com/usersummary-service/usersummary/daily?calendarDate=2026-11-27")
}

@Test func tokenFormats() throws {
    #expect(try GarminClient.parseToken(Data("plain-token\n".utf8)) == "plain-token")
    #expect(try GarminClient.parseToken(Data(#""quoted""#.utf8)) == "quoted")
    #expect(try GarminClient.parseToken(Data(#"{"accessToken":"camel"}"#.utf8)) == "camel")
    #expect(throws: GarminError.invalidResponse) { try GarminClient.parseToken(Data("<html>".utf8)) }
    #expect(throws: GarminError.invalidResponse) { try GarminClient.parseToken(Data("{}".utf8)) }
}

@Test func renewsTokenAfter401() async throws {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "one"), .init(status: 200, body: "two")],
        "usersummary": [.init(status: 401, body: ""), .init(status: 200, body: #"{"totalSteps":1}"#)],
    ])
    let data = try await GarminClient(key: "secret-key", transport: fake).read(.daily, day: day)
    #expect(parseObject(data)?["totalSteps"] as? Int == 1)
    #expect(fake.count(tokenPath) == 2)
    #expect(fake.requests.last?.value(forHTTPHeaderField: "Authorization") == "Bearer two")
}

@Test func errorMapping() async {
    func outcome(_ token: FakeTransport.Reply, _ data: FakeTransport.Reply) async -> GarminError? {
        let fake = FakeTransport([tokenPath: [token], "usersummary": [data]])
        do { _ = try await GarminClient(key: "secret-key", transport: fake).read(.daily, day: day) }
        catch let error as GarminError { return error }
        catch { return nil }
        return nil
    }
    let ok = FakeTransport.Reply(status: 200, body: "tok")
    #expect(await outcome(.init(status: 401, body: ""), ok) == .unauthorized)
    #expect(await outcome(ok, .init(status: 429, body: "", headers: ["Retry-After": "120"]))
        == .rateLimited(retryAfter: 120))
    #expect(await outcome(ok, .init(status: 429, body: "")) == .rateLimited(retryAfter: 900))
    #expect(await outcome(ok, .init(status: 503, body: "")) == .http(503))
    #expect(await outcome(ok, .init(status: 200, body: #"{"calendarDate":"2026-11-26"}"#)) == .invalidResponse)
    #expect(await outcome(ok, .init(status: 200, body: "[]")) == .invalidResponse)
}

@Test func noContentMeansNoRecord() async throws {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "dailySleep": [.init(status: 204, body: "")],
        "usersummary": [.init(status: 200, body: "null")],
    ])
    let client = GarminClient(key: "secret-key", transport: fake)
    #expect(try await client.read(.sleep, day: day) == nil)
    #expect(try await client.read(.daily, day: day) == nil)
}

@Test func networkErrorsAreRedacted() async {
    let fake = FakeTransport([:]) // throws URLError for every request
    await #expect(throws: GarminError.network) {
        try await GarminClient(key: "secret-key", transport: fake).read(.daily, day: day)
    }
}

@Test func serviceFetchesSleepHourlyAndBacksOffAfter429() async {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [
            .init(status: 200, body: #"{"totalSteps":100}"#),
            .init(status: 200, body: #"{"totalSteps":200}"#),
            .init(status: 429, body: "", headers: ["Retry-After": "600"]),
            .init(status: 200, body: #"{"totalSteps":300}"#),
        ],
        "dailyHeartRate": [.init(status: 200, body: #"{"heartRateValues":[]}"#)],
        "dailySleep": [.init(status: 200, body: #"{"sleepScores":{"overall":{"value":80}}}"#)],
        "calendarDate=2026-11-26": [.init(status: 200, body: "{}")],
        "dailyHeartRate?date=2026-11-26": [.init(status: 200, body: "{}")],
    ])
    let start = ISO8601DateFormatter().date(from: "2026-11-27T00:00:00Z")!
    let clock = TestClock(start)
    let service = StatsService(transport: fake, gate: clock.gate())
    let b = builder()
    var state = await service.refresh(key: "secret-key", builder: b, now: start)
    #expect(state.snapshot?.reading(.steps).value == 100)
    #expect(state.snapshot?.reading(.sleepScore).value == 80)
    state = await service.refresh(key: "secret-key", builder: b, now: start.addingTimeInterval(600))
    #expect(state.snapshot?.reading(.steps).value == 200)
    #expect(state.snapshot?.reading(.sleepScore).value == 80) // cached
    #expect(fake.count("dailySleep") == 1)
    clock.now = start.addingTimeInterval(1200)
    state = await service.refresh(key: "secret-key", builder: b, now: start.addingTimeInterval(1200))
    #expect(state.error == .rateLimited(retryAfter: 600))
    #expect(state.retryAt == start.addingTimeInterval(1800))
    #expect(state.snapshot?.reading(.steps).value == 200) // last good value kept
    let requests = fake.requests.count
    clock.now = start.addingTimeInterval(1500)
    state = await service.refresh(key: "secret-key", builder: b, now: start.addingTimeInterval(1500))
    #expect(fake.requests.count == requests) // still backing off
    clock.now = start.addingTimeInterval(1900)
    state = await service.refresh(key: "secret-key", builder: b, now: start.addingTimeInterval(1900))
    #expect(state.error == nil)
    #expect(state.snapshot?.reading(.steps).value == 300)
    #expect(fake.count("dailySleep") == 1)
    state = await service.refresh(key: "secret-key", builder: b, now: start.addingTimeInterval(3700))
    #expect(fake.count("dailySleep") == 2)
}

@Test func serviceDropsPreviousDayOnFailureAndRequiresKey() async {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":100}"#), .init(status: 503, body: "")],
        "calendarDate=2026-11-26": [.init(status: 200, body: "{}")],
        "dailyHeartRate?date=2026-11-26": [.init(status: 200, body: "{}")],
        "dailyHeartRate": [.init(status: 200, body: #"{"heartRateValues":[]}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let service = StatsService(transport: fake)
    let start = ISO8601DateFormatter().date(from: "2026-11-27T12:00:00Z")!
    var state = await service.refresh(key: "secret-key", builder: builder(), now: start)
    #expect(state.snapshot?.day == "2026-11-27")
    state = await service.refresh(key: "secret-key", builder: builder(), now: start.addingTimeInterval(86400))
    #expect(state.error == .http(503))
    #expect(state.snapshot == nil)
    state = await service.refresh(key: nil, builder: builder(), now: start)
    #expect(state.error == .missingKey)
}

@Test func rebuildAppliesNewHeartRateWindow() async {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let ms = { (offset: Double) in Int((now.timeIntervalSince1970 + offset) * 1000) }
    let body = #"{"heartRateValues":[[\#(ms(-50 * 60)),100],[\#(ms(-60)),60]]}"#
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: "{}")],
        "dailyHeartRate": [.init(status: 200, body: body)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let service = StatsService(transport: fake)
    var state = await service.refresh(key: "secret-key", builder: builder(window: 15), now: now)
    #expect(state.snapshot?.reading(.heartRate).value == 60)
    state = await service.rebuild(builder: builder(window: 60))
    #expect(state.snapshot?.reading(.heartRate).value == 80)
}

@Test func fixtureTransportServesFolder() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    try Data(#"{"totalSteps":42}"#.utf8).write(to: dir.appendingPathComponent("daily.json"))
    let client = GarminClient(key: "fixture", transport: FixtureTransport(directory: dir))
    #expect(parseObject(try await client.read(.daily, day: day))?["totalSteps"] as? Int == 42)
    #expect(try await client.read(.sleep, day: day) == nil)
    // A dated file wins for its day; other days fall back to the undated file.
    try Data(#"{"totalSteps":7}"#.utf8).write(to: dir.appendingPathComponent("daily-2026-01-02.json"))
    #expect(parseObject(try await client.read(.daily, day: "2026-01-02"))?["totalSteps"] as? Int == 7)
    #expect(parseObject(try await client.read(.daily, day: "2026-01-03"))?["totalSteps"] as? Int == 42)
}

@Test func continuousMeasuresFallBackToYesterdayUntilTodayHasData() async {
    let now = ISO8601DateFormatter().date(from: "2026-11-26T13:40:00Z")! // 00:40 in Melbourne
    let ms = Int((now.timeIntervalSince1970 - 3 * 3600) * 1000)
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "calendarDate=2026-11-27": [.init(status: 200, body: #"{"totalSteps":null}"#)],
        "dailyHeartRate?date=2026-11-27": [.init(status: 200, body: #"{"heartRateValues":null}"#)],
        "calendarDate=2026-11-26": [.init(status: 200, body: #"{"totalSteps":9000,"bodyBatteryMostRecentValue":41}"#)],
        "dailyHeartRate?date=2026-11-26": [.init(status: 200, body: #"{"heartRateValues":[[\#(ms),66]]}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let service = StatsService(transport: fake)
    var state = await service.refresh(key: "secret-key", builder: builder(), now: now)
    let s = state.snapshot!
    #expect(s.day == "2026-11-27")
    #expect(s.reading(.steps).value == nil) // day totals never fall back
    #expect(s.reading(.bodyBattery).value == 41)
    #expect(s.reading(.bodyBattery).detail == "41 at last reading yesterday")
    #expect(s.reading(.heartRate).value == 66)
    #expect(s.reading(.heartRate).detail.contains("yesterday"))
    // Yesterday is cached for an hour.
    state = await service.refresh(key: "secret-key", builder: builder(), now: now.addingTimeInterval(600))
    #expect(fake.count("calendarDate=2026-11-26") == 1)
    #expect(state.snapshot?.reading(.bodyBattery).value == 41)
}

@Test func todaysValuesNeedNoFallbackRequest() async {
    let now = ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!
    let ms = Int((now.timeIntervalSince1970 - 600) * 1000)
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"bodyBatteryMostRecentValue":70}"#)],
        "dailyHeartRate": [.init(status: 200, body: #"{"heartRateValues":[[\#(ms),60]]}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let state = await StatsService(transport: fake).refresh(key: "secret-key", builder: builder(), now: now)
    #expect(state.snapshot?.reading(.bodyBattery).detail == "70 now")
    #expect(fake.count("usersummary") == 1)
    #expect(fake.count("dailyHeartRate") == 1)
}

@Test func rateLimitWinsOverConcurrentFailure() async {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 503, body: "")],
        "dailyHeartRate": [.init(status: 429, body: "", headers: ["Retry-After": "300"])],
    ])
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let state = await StatsService(transport: fake, gate: TestClock(now).gate())
        .refresh(key: "secret-key", builder: builder(), now: now)
    #expect(state.error == .rateLimited(retryAfter: 300))
    #expect(state.retryAt == now.addingTimeInterval(300))
}

@Test func backoffAcrossMidnightDropsYesterdaysTotals() async {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":5000,"bodyBatteryMostRecentValue":40}"#),
                        .init(status: 429, body: "", headers: ["Retry-After": "7200"])],
        "dailyHeartRate": [.init(status: 200, body: #"{"heartRateValues":[[1795700000000,60]]}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let service = StatsService(transport: fake)
    let late = ISO8601DateFormatter().date(from: "2026-11-27T12:30:00Z")! // 23:30 Melbourne
    var state = await service.refresh(key: "secret-key", builder: builder(), now: late)
    #expect(state.snapshot?.reading(.steps).value == 5000)
    state = await service.refresh(key: "secret-key", builder: builder(), now: late.addingTimeInterval(600))
    #expect(state.error == .rateLimited(retryAfter: 7200))
    #expect(state.snapshot?.reading(.steps).value == 5000) // same day: keep, flagged
    state = await service.refresh(key: "secret-key", builder: builder(), now: late.addingTimeInterval(3600))
    #expect(state.snapshot == nil) // next day, still backing off: no stale totals
}

@Test func optionalRequestFailuresKeepTodaysValues() async {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "calendarDate=2026-11-27": [.init(status: 200, body: #"{"totalSteps":1234}"#)],
        "dailyHeartRate?date=2026-11-27": [.init(status: 200, body: "{}")],
        "calendarDate=2026-11-26": [.init(status: 500, body: "")],
        "dailyHeartRate?date=2026-11-26": [.init(status: 200, body: "{}")],
        "dailySleep": [.init(status: 502, body: "")],
    ])
    let now = ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!
    let state = await StatsService(transport: fake).refresh(key: "secret-key", builder: builder(), now: now)
    #expect(state.error == nil)
    #expect(state.snapshot?.reading(.steps).value == 1234)
    #expect(state.snapshot?.reading(.bodyBattery).value == nil)
}

/// Holds every data request until released, to test changes during a refresh.
final class SlowTransport: HTTPTransport, @unchecked Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let token = request.url!.path.hasSuffix("/token")
        if !token { try await Task.sleep(for: .milliseconds(200)) }
        let body = token ? "tok" : #"{"totalSteps":99}"#
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

@Test func resetDuringRefreshDiscardsOldResults() async throws {
    let service = StatsService(transport: SlowTransport())
    let running = Task { await service.refresh(key: "old-key-123", builder: builder()) }
    try await Task.sleep(for: .milliseconds(50))
    await service.reset()
    _ = await running.value
    #expect(await service.current().snapshot == nil)
    // A new refresh is not blocked by the abandoned one.
    let state = await service.refresh(key: "new-key-456", builder: builder())
    #expect(state.snapshot?.reading(.steps).value == 99)
}

/// A settable clock for rate-limit deadlines.
final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Date
    init(_ start: Date) { value = start }
    var now: Date {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
    func gate() -> RateLimitGate { RateLimitGate(clock: { [self] in now }) }
}

@Test func rateLimitGateKeepsTheLaterDeadline() async {
    let clock = TestClock(Date(timeIntervalSince1970: 1_800_000_000))
    let gate = clock.gate()
    #expect(await gate.remaining() == nil)
    await gate.limit(retryAfter: 600)
    clock.now += 100
    #expect(await gate.remaining() == 500)
    await gate.limit(retryAfter: 60) // an earlier deadline never shortens the wait
    #expect(await gate.remaining() == 500)
    clock.now += 500
    #expect(await gate.remaining() == nil)
}

@Test func rateLimitFromHistoryPausesRefreshes() async throws {
    let clock = TestClock(ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!)
    let gate = clock.gate()
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        // Today and yesterday's fallback succeed; the history fetch then gets a 429.
        "usersummary": [.init(status: 200, body: #"{"totalSteps":10}"#),
                        .init(status: 200, body: #"{"totalSteps":10}"#),
                        .init(status: 429, body: "", headers: ["Retry-After": "600"])],
        "dailyHeartRate": [.init(status: 200, body: "{}")],
        "dailySleep": [.init(status: 200, body: #"{"sleepScores":{"overall":{"value":80}}}"#)],
    ])
    let service = StatsService(transport: fake, gate: gate)
    let state = await service.refresh(key: "secret-key", builder: builder(), now: clock.now)
    #expect(state.error == nil)
    // The history fetch (same key, same gate) gets a 429 two minutes later.
    clock.now += 120
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let history = HistoryService(store: HistoryStore(url: dir.appendingPathComponent("h.json")),
                                 transport: fake, pause: .zero, gate: gate)
    await history.update(key: "secret-key", today: "2026-11-27", now: clock.now, timeZone: melbourne)
    #expect(await gate.deadline == clock.now.addingTimeInterval(600))
    let sent = fake.requests.count
    // Even a forced refresh sends nothing until the deadline, and shows when it ends.
    clock.now += 60
    let paused = await service.refresh(key: "secret-key", builder: builder(), now: clock.now, force: true)
    #expect(fake.requests.count == sent)
    #expect(paused.retryAt == clock.now.addingTimeInterval(540))
    #expect(paused.snapshot?.reading(.steps).value == 10) // last good values kept
}

@Test func unscoredSleepIsRetriedSooner() async {
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":1}"#)],
        "dailyHeartRate": [.init(status: 200, body: "{}")],
        // A record exists but has no score yet.
        "dailySleep": [.init(status: 200, body: #"{"sleepTimeSeconds":25000}"#)],
    ])
    let service = StatsService(transport: fake)
    let start = ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!
    _ = await service.refresh(key: "secret-key", builder: builder(), now: start)
    _ = await service.refresh(key: "secret-key", builder: builder(), now: start.addingTimeInterval(10 * 60))
    #expect(fake.count("dailySleep") == 1)
    _ = await service.refresh(key: "secret-key", builder: builder(), now: start.addingTimeInterval(16 * 60))
    #expect(fake.count("dailySleep") == 2)
    #expect(!StatsService.hasSleepScore(Data("{}".utf8)))
    #expect(StatsService.hasSleepScore(Data(#"{"sleepScores":{"overall":{"value":0}}}"#.utf8)))
}

@Test func delayedUploadUsesSampleWindowAcrossMidnight() async {
    // 00:45 Melbourne. The latest upload ends at 00:05, not at wall clock time.
    let now = ISO8601DateFormatter().date(from: "2026-11-26T13:45:00Z")!
    let midnight = Int((now.timeIntervalSince1970 - 45 * 60) * 1000)
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "fixture")],
        "calendarDate=2026-11-27": [.init(status: 200, body: #"{"bodyBatteryMostRecentValue":70}"#)],
        "calendarDate=2026-11-26": [.init(status: 503, body: "")],
        "dailyHeartRate?date=2026-11-27": [.init(status: 200, body: #"{"heartRateValues":[[\#(midnight+300000),100]]}"#)],
        "dailyHeartRate?date=2026-11-26": [.init(status: 200, body: #"{"heartRateValues":[[\#(midnight-300000),60]]}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let service = StatsService(transport: fake)
    let state = await service.refresh(key: "fixture", builder: builder(), now: now)
    let next = await service.refresh(key: "fixture", builder: builder(), now: now.addingTimeInterval(300))
    #expect(next.snapshot?.reading(.heartRate).value == 80)
    #expect(fake.count("dailyHeartRate?date=2026-11-26") == 1)
    #expect(state.snapshot?.reading(.heartRate).value == 80)
}
