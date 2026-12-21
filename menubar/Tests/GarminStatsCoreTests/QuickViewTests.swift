import Foundation
import Testing
@testable import GarminStatsCore

@Test func quickViewMigratesIndependentlyAndPreservesSelectionOrder() {
    withScratchDefaults { defaults in
        defaults.set(Data(#"{"barStats":["distance"],"refreshMinutes":5}"#.utf8), forKey: Preferences.storageKey)
        var prefs = Preferences.load(defaults)
        #expect(prefs.yesterdayStats == [.steps, .heartRate, .sleepScore, .stress])
        prefs.setYesterdayStats([.distance, .steps, .steps, .stress, .floors, .bodyBattery, .sleepScore])
        prefs.save(defaults)
        let loaded = Preferences.load(defaults)
        #expect(loaded.yesterdayStats == [.distance, .steps, .stress, .floors, .bodyBattery])
        #expect(loaded.barStats == [.distance])
        #expect(loaded.refreshMinutes == 5)
        prefs.setYesterdayStats([])
        prefs.save(defaults)
        #expect(Preferences.load(defaults).yesterdayStats.isEmpty)
    }
}

@Test func yesterdayAverageDeduplicatesAndUsesLocalCalendarBoundaries() throws {
    for day in ["2026-04-05", "2026-10-04"] { // 25-hour and 23-hour days
        let start = try #require(startOfDay(day, timeZone: melbourne)).timeIntervalSince1970 * 1000
        let end = try #require(endOfDay(day, timeZone: melbourne)).timeIntervalSince1970 * 1000 + 1000
        let samples: [[Any]] = [[start - 1, 180], [start, 60], [start, 90], [start + 1, 0],
                                [start + 2, -1], [start + 3, true], [start + 4, 301],
                                [end - 1, 81], [end, 160]]
        let average = HistoryDay.average(["heartRateValues": samples], day: day, timeZone: melbourne)
        #expect(average == 70.5)
        #expect(HistoryDay.average(nil, day: day, timeZone: melbourne) == nil)
    }
}

@Test func yesterdayDisplayKeepsMissingZeroAndDailyValuesDistinct() {
    var metrics = DayMetrics()
    metrics.steps = 0
    metrics.bodyBatteryHigh = 88
    metrics.distanceMeters = 1609.344
    let entry = HistoryDay(fetched: Date(), metrics: metrics, averageHeartRate: 71.6)
    #expect(builder().dailyValue(.steps, entry: entry) == "0")
    #expect(builder().dailyValue(.stress, entry: entry) == "—")
    #expect(builder().dailyValue(.heartRate, entry: nil) == "—")
    #expect(builder().dailyValue(.heartRate, entry: entry) == "72 bpm")
    #expect(entry.metrics.value(.heartRate) == nil)
    #expect(builder().dailyValue(.bodyBattery, entry: entry) == "88")
    #expect(builder(metric: false).dailyValue(.distance, entry: entry) == "1.0 mi")
}

@Test func yesterdayUpgradesExistingCacheAndRefreshesAfterLateSync() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = HistoryStore(url: dir.appendingPathComponent("history.json"))
    let yesterday = "2026-11-26"
    let start = try #require(startOfDay(yesterday, timeZone: melbourne))
    let ms = Int(start.timeIntervalSince1970 * 1000)
    let now = start.addingTimeInterval(26 * 3600)
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":456}"#)],
        "dailySleep": [.init(status: 204, body: "")],
        "dailyHeartRate": [.init(status: 200, body: "{\"heartRateValues\":[[\(ms),62]]}"),
                           .init(status: 200, body: "{\"heartRateValues\":[[\(ms),62],[\(ms+1),82]]}")],
    ])
    let service = HistoryService(store: store, transport: fake, pause: .zero)
    await service.update(key: "fixture", today: day, now: now, timeZone: melbourne)
    #expect(fake.count("dailyHeartRate") == 0)
    await service.update(key: "fixture", today: day, now: now, timeZone: melbourne) { date, entry in
        #expect(date == yesterday)
        #expect(entry.averageHeartRate == 62)
        #expect(entry.metrics.steps == 456)
    }
    #expect(fake.count("usersummary") == 28)
    #expect(fake.count("dailyHeartRate?date=2026-11-26") == 1)
    let restart = HistoryService(store: store, transport: fake, pause: .zero)
    await restart.update(key: "fixture", today: day, now: now.addingTimeInterval(3600),
                         timeZone: melbourne) { _, _ in }
    #expect(fake.count("dailyHeartRate") == 1)
    #expect(await restart.history(key: "other").isEmpty)
    await restart.update(key: "fixture", today: day, now: now.addingTimeInterval(21600),
                         timeZone: melbourne) { _, _ in }
    #expect(fake.count("dailyHeartRate") == 2)
    #expect(store.load().days[yesterday]?.averageHeartRate == 72)
    let raw = try String(contentsOf: store.url, encoding: .utf8)
    #expect(!raw.contains("heartRateValues"))
}

@Test func optionalAverageRateLimitPreservesSummaryAndStopsBackfill() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let fake = FakeTransport([
        tokenPath: [.init(status: 200, body: "tok")],
        "usersummary": [.init(status: 200, body: #"{"totalSteps":0}"#)],
        "dailySleep": [.init(status: 204, body: "")],
        "dailyHeartRate": [.init(status: 429, body: "")],
    ])
    let now = try #require(startOfDay(day, timeZone: melbourne))
    let gate = RateLimitGate(clock: { now })
    let service = HistoryService(store: HistoryStore(url: dir.appendingPathComponent("days.json")),
                                 transport: fake, pause: .zero, gate: gate)
    await service.update(key: "fixture", today: day, now: now, timeZone: melbourne) { _, _ in }
    #expect(await gate.remaining() == 900)
    #expect(fake.count("usersummary") == 1)
    #expect(await service.history(key: "fixture")["2026-11-26"]?.metrics.steps == 0)
}
