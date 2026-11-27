import Foundation
import Testing
@testable import GarminStatsCore

/// History where day `i` days before `today` has the given steps, fetched after the day ended.
func history(today: String, _ values: [Int: Double], partial: Set<Int> = []) -> [String: HistoryDay] {
    var result: [String: HistoryDay] = [:]
    for (offset, steps) in values {
        var day = today
        for _ in 0..<offset { day = previousDay(day, timeZone: melbourne)! }
        let end = endOfDay(day, timeZone: melbourne)!
        var metrics = DayMetrics()
        metrics.steps = steps
        metrics.restingHeartRate = 50 + Double(offset % 5)
        result[day] = HistoryDay(fetched: partial.contains(offset) ? end.addingTimeInterval(-3600)
                                                                   : end.addingTimeInterval(3600),
                                 metrics: metrics)
    }
    return result
}

@Test func dayMetricsFollowValidationRules() {
    let daily = json(#"{"totalSteps":0,"restingHeartRate":0,"averageStressLevel":-1,"bodyBatteryHighestValue":88,"moderateIntensityMinutes":10,"floorsAscended":7.9}"#)
    let sleep = json(#"{"sleepScores":{"overall":{"value":81}}}"#)
    let m = DayMetrics(daily: daily, sleep: sleep)
    #expect(m.steps == 0)
    #expect(m.restingHeartRate == nil)
    #expect(m.stress == nil)
    #expect(m.value(.bodyBattery) == 88)
    #expect(m.intensityMinutes == nil) // vigorous missing
    #expect(m.floors == 7)
    #expect(m.value(.sleepScore) == 81)
    #expect(m.value(.heartRate) == nil)
}

@Test func baselineUsesCompletePriorDaysOnly() {
    let today = "2026-11-27"
    var values: [Int: Double] = [:]
    for offset in 1...28 { values[offset] = Double(offset * 100) }
    values[0] = 99_999   // today: never in its own baseline
    values[29] = 99_999  // outside the 28-day window
    let h = history(today: today, values, partial: [28])
    let b = Baseline.compute(.steps, history: h, today: today, timeZone: melbourne)
    #expect(b.observations == 27) // day 28 was fetched before it ended
    #expect(b.median == 1400)
    #expect(b.isAvailable)
    #expect(b.recent == [700, 600, 500, 400, 300, 200, 100])
    #expect(b.position(of: 50) == .below)
    #expect(b.position(of: 1400) == .within)
    #expect(b.position(of: 5000) == .above)
}

@Test func baselineNeedsSevenDays() {
    let h = history(today: "2026-11-27", [1: 5000, 2: 6000, 3: 7000, 5: 8000, 8: 9000, 9: 1, 10: 2])
    let b = Baseline.compute(.steps, history: h, today: "2026-11-27", timeZone: melbourne)
    #expect(b.observations == 7)
    #expect(b.isAvailable)
    let short = Baseline.compute(.steps, history: history(today: "2026-11-27", [1: 5000, 2: 6000]),
                                 today: "2026-11-27", timeZone: melbourne)
    #expect(!short.isAvailable)
    #expect(short.position(of: 1) == nil)
    #expect(short.recent == [nil, nil, nil, nil, nil, 6000, 5000])
}

@Test func percentilesInterpolate() {
    #expect(Baseline.percentile([1, 2, 3, 4], 0.5) == 2.5)
    #expect(Baseline.percentile([10], 0.9) == 10)
    #expect(Baseline.percentile([], 0.5) == nil)
}

@Test func sparklineScalesAndMarksMissing() {
    #expect(sparkline([1, 2, nil, 8]) == "▁▂·█")
    #expect(sparkline([5, 5]) == "▄▄")
    #expect(sparkline([nil, nil]) == "··")
}

@Test func dueDaysFetchMissingPartialAndSettling() {
    let today = "2026-11-27"
    let now = endOfDay("2026-11-26", timeZone: melbourne)!.addingTimeInterval(9 * 3600)
    var values: [Int: Double] = [:]
    for offset in 1...28 { values[offset] = 1000 }
    var h = history(today: today, values, partial: [10])
    h.removeValue(forKey: "2026-11-20") // 7 days ago: missing
    // Recent entries fetched an hour after day end; settling days refetch after 6 hours.
    let due = HistoryService.due(h, today: today, now: now, timeZone: melbourne)
    #expect(due.contains("2026-11-20"))
    #expect(due.contains("2026-11-17")) // partial (offset 10)
    #expect(due.contains("2026-11-24")) // settling, fetched > 6 h ago
    #expect(!due.contains("2026-11-23")) // older than settling window and final
    #expect(!due.contains(today))
    // A recent day fetched a full day after it ended is final.
    h["2026-11-25"]?.fetched = endOfDay("2026-11-25", timeZone: melbourne)!.addingTimeInterval(25 * 3600)
    #expect(!HistoryService.due(h, today: today, now: now.addingTimeInterval(7 * 3600), timeZone: melbourne)
        .contains("2026-11-25"))
}

@Test func historyServiceFetchesCachesAndBacksOff() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = HistoryStore(url: dir.appendingPathComponent("history.json"))
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":4321,"restingHeartRate":52}"#)],
        "dailySleep": [.init(status: 200, body: #"{"sleepScores":{"overall":{"value":77}}}"#)],
    ])
    let service = HistoryService(store: store, transport: fake, pause: .zero)
    let now = ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!
    let changed = await service.update(key: "secret-key", today: "2026-11-27", now: now, timeZone: melbourne)
    #expect(changed)
    #expect(fake.count("usersummary") == 28)
    #expect(fake.count("dailySleep") == 28)
    // Persisted privately and reloaded.
    let attributes = try FileManager.default.attributesOfItem(atPath: store.url.path)
    #expect((attributes[.posixPermissions] as? Int) == 0o600)
    let reloaded = HistoryService(store: store, transport: fake, pause: .zero)
    let days = await reloaded.history(key: "secret-key")
    #expect(days.count == 28)
    #expect(days["2026-11-26"]?.metrics.sleepScore == 77)
    // Nothing due an hour later.
    let again = await reloaded.update(key: "secret-key", today: "2026-11-27",
                                      now: now.addingTimeInterval(3600), timeZone: melbourne)
    #expect(!again)
    #expect(fake.count("usersummary") == 28)

    let limited = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: "{}"), .init(status: 429, body: "", headers: ["Retry-After": "900"])],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    // The 429 arrives two minutes into the backfill; the wait counts from then.
    let answered = now.addingTimeInterval(120)
    let other = HistoryService(store: HistoryStore(url: dir.appendingPathComponent("other.json")),
                               transport: limited, pause: .zero, gate: RateLimitGate(clock: { answered }))
    await other.update(key: "secret-key", today: "2026-11-27", now: now, timeZone: melbourne)
    #expect(await other.history(key: "secret-key").count == 1)
    #expect(await other.retryAt == answered.addingTimeInterval(900))
    let blocked = await other.update(key: "secret-key", today: "2026-11-27",
                                     now: now.addingTimeInterval(60), timeZone: melbourne)
    #expect(!blocked)
}

@Test func baselineTextAndMarkers() {
    var values: [Int: Double] = [:]
    for offset in 1...10 { values[offset] = Double(6000 + offset * 100) }
    let h = history(today: "2026-11-27", values)
    let steps = Baseline.compute(.steps, history: h, today: "2026-11-27", timeZone: melbourne)
    let text = builder().baselineText(.steps, steps)!
    #expect(text.hasPrefix("Usual 6,550 per full day · most days 6,190–6,910 · 7 d "))
    #expect(text.hasSuffix("█▇▆▅▃▂▁"))
    #expect(builder().baselineText(.heartRate, steps) == nil)
    let short = Baseline.compute(.steps, history: history(today: "2026-11-27", [1: 1]),
                                 today: "2026-11-27", timeZone: melbourne)
    #expect(builder().baselineText(.steps, short)!.hasPrefix("Building baseline (1 of 7 days) · 7 d "))
    // Resting HR 50–54 in history (offset % 5).
    let rhr = Baseline.compute(.restingHeartRate, history: h, today: "2026-11-27", timeZone: melbourne)
    #expect(unusualMarker(.restingHeartRate, value: 60, baseline: rhr) == "↑")
    #expect(unusualMarker(.restingHeartRate, value: 45, baseline: rhr) == "↓")
    #expect(unusualMarker(.restingHeartRate, value: 52, baseline: rhr) == "")
    #expect(unusualMarker(.steps, value: 1, baseline: steps) == "") // still accumulating
    #expect(unusualMarker(.restingHeartRate, value: 60, baseline: short) == "")
}

@Test func historyBelongsToTheKeyThatFetchedIt() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = HistoryStore(url: dir.appendingPathComponent("history.json"))
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":4321}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    let now = ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!
    let first = HistoryService(store: store, transport: fake, pause: .zero)
    await first.update(key: "account-a-key", today: "2026-11-27", now: now, timeZone: melbourne)
    #expect(await first.history(key: "account-a-key").count == 28)
    // The tag on disk does not contain the key.
    let raw = try String(contentsOf: store.url, encoding: .utf8)
    #expect(!raw.contains("account-a-key"))
    // After a restart with another key (e.g. changed via --set-key), A's days are not used
    // and are replaced on the next update.
    let restarted = HistoryService(store: store, transport: fake, pause: .zero)
    #expect(await restarted.history(key: "account-b-key").isEmpty)
    #expect(await restarted.history(key: nil).isEmpty)
    await restarted.update(key: "account-b-key", today: "2026-11-27", now: now, timeZone: melbourne)
    #expect(fake.count("usersummary") == 56)
    #expect(await restarted.history(key: "account-a-key").isEmpty)
    #expect(HistoryStore(url: store.url).load().owner == HistoryService.owner(of: "account-b-key"))
}

@Test func resetDuringHistoryUpdateDiscardsOldAccountsDays() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = HistoryStore(url: dir.appendingPathComponent("history.json"))
    let service = HistoryService(store: store, transport: SlowTransport(), pause: .zero)
    let running = Task { await service.update(key: "old-key-123", today: "2026-11-27") }
    try await Task.sleep(for: .milliseconds(50))
    await service.reset()
    #expect(await running.value == false)
    #expect(await service.history(key: "old-key-123").isEmpty)
    #expect(!FileManager.default.fileExists(atPath: store.url.path))
}

@Test func keyRemovedElsewhereDuringUpdateIsNotWrittenBack() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = HistoryStore(url: dir.appendingPathComponent("history.json"))
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":4321}"#)],
        "dailySleep": [.init(status: 204, body: "")],
    ])
    // e.g. `GarminStats --delete-key` ran in Terminal while the app was fetching.
    let service = HistoryService(store: store, transport: fake, pause: .zero, isKeyCurrent: { _ in false })
    let now = ISO8601DateFormatter().date(from: "2026-11-27T01:00:00Z")!
    let changed = await service.update(key: "old-key-123", today: "2026-11-27", now: now, timeZone: melbourne)
    #expect(!changed)
    #expect(await service.history(key: "old-key-123").isEmpty)
    #expect(!FileManager.default.fileExists(atPath: store.url.path))
}
