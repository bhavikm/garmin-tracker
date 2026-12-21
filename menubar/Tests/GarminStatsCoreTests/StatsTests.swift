import Foundation
import Testing
@testable import GarminStatsCore

let melbourne = TimeZone(identifier: "Australia/Melbourne")!
let english = Locale(identifier: "en_AU")

func builder(window: Int = 30, metric: Bool = true) -> SnapshotBuilder {
    SnapshotBuilder(heartRateWindowMinutes: window, usesMetric: metric, timeZone: melbourne, locale: english)
}

func json(_ text: String) -> JSONObject { parseObject(Data(text.utf8))! }

@Test func numberRejectsBooleansNonFiniteAndOutOfRange() {
    let object = json(#"{"t":true,"n":-1,"z":0,"x":101,"s":"5","v":42.5}"#)
    #expect(number(object["t"]) == nil)
    #expect(number(object["n"]) == nil)
    #expect(number(object["z"]) == 0)
    #expect(number(object["x"], maximum: 100) == nil)
    #expect(number(object["s"]) == nil)
    #expect(number(object["v"]) == 42.5)
    #expect(number(nil) == nil)
}

@Test func dailySummaryValues() {
    let daily = json("""
    {"calendarDate":"2026-11-27","totalSteps":7749,"dailyStepGoal":5290,
     "bodyBatteryMostRecentValue":35,"bodyBatteryHighestValue":80,"bodyBatteryLowestValue":20,
     "restingHeartRate":53,"lastSevenDaysAvgRestingHeartRate":54,"averageStressLevel":25,
     "maxStressLevel":89,"stressQualifier":"BALANCED","moderateIntensityMinutes":10,
     "vigorousIntensityMinutes":5,"activeKilocalories":228,"totalKilocalories":2206,
     "floorsAscended":7.9,"userFloorsAscendedGoal":10,"totalDistanceMeters":6276}
    """)
    let s = builder().build(day: "2026-11-27", daily: daily, heartRate: nil, sleep: nil, now: Date())
    #expect(s.reading(.steps).compact == "7,749")
    #expect(s.reading(.steps).detail == "7,749 of 5,290 goal (146%)")
    #expect(s.reading(.bodyBattery).compact == "35")
    #expect(s.reading(.bodyBattery).detail == "35 now · high 80 · low 20")
    #expect(s.reading(.restingHeartRate).detail == "53 bpm · 7-day avg 54")
    #expect(s.reading(.stress).detail == "25 avg · max 89 · Balanced")
    #expect(s.reading(.intensityMinutes).compact == "20")
    #expect(s.reading(.activeCalories).compact == "228")
    #expect(s.reading(.floors).compact == "7")
    #expect(s.reading(.distance).compact == "6.3 km")
    #expect(builder(metric: false).distance(1609.344) == "1.0 mi")
}

@Test func missingIsNotZero() {
    let daily = json(#"{"totalSteps":0,"averageStressLevel":-1,"bodyBatteryMostRecentValue":null}"#)
    let s = builder().build(day: "2026-11-27", daily: daily, heartRate: nil, sleep: nil, now: Date())
    #expect(s.reading(.steps).value == 0)
    #expect(s.reading(.steps).compact == "0")
    #expect(s.reading(.stress).value == nil)
    #expect(s.reading(.stress).compact == StatReading.missing)
    #expect(s.reading(.bodyBattery).value == nil)
    #expect(s.reading(.intensityMinutes).value == nil)
    let empty = builder().build(day: "2026-11-27", daily: nil, heartRate: nil, sleep: nil, now: Date())
    for kind in StatKind.allCases { #expect(empty.reading(kind).value == nil) }
}

@Test func heartRateAveragesWindowEndingAtNewestSample() {
    let base = 1_795_179_600_000.0 // ms
    let minute = 60_000.0
    // Samples every 2 minutes for an hour; a null gap; a zero (invalid) reading.
    var rows: [String] = []
    for i in 0..<30 { rows.append("[\(Int(base + Double(i) * 2 * minute)),\(60 + i)]") }
    rows.append("[\(Int(base + 61 * minute)),null]")
    rows.append("[\(Int(base + 62 * minute)),0]")
    let payload = json(#"{"heartRateValues":[\#(rows.joined(separator: ","))]}"#)
    let newest = Date(timeIntervalSince1970: (base + 58 * minute) / 1000)
    let now = newest.addingTimeInterval(3 * 60 * 60) // watch synced hours ago
    let s = builder(window: 10).build(day: "2026-11-21", daily: nil, heartRate: payload, sleep: nil, now: now)
    // Window (48, 58] minutes → samples at 50,52,54,56,58 → 85...89.
    #expect(s.reading(.heartRate).value == 87)
    #expect(s.latestHeartRateSample == newest)
    #expect(s.reading(.heartRate).detail.contains("latest 89"))
    #expect(s.reading(.heartRate).detail.hasPrefix("87 bpm avg, 10 min to "))
}

@Test func heartRateIgnoresFutureSamplesAndEmptySeries() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let future = Int((now.timeIntervalSince1970 + 3600) * 1000)
    let past = Int((now.timeIntervalSince1970 - 60) * 1000)
    let payload = json(#"{"heartRateValues":[[\#(past),70],[\#(future),150]]}"#)
    let s = builder().build(day: "x", daily: nil, heartRate: payload, sleep: nil, now: now)
    #expect(s.reading(.heartRate).value == 70)
    let none = builder().build(day: "x", daily: nil, heartRate: json(#"{"heartRateValues":null}"#), sleep: nil, now: now)
    #expect(none.reading(.heartRate).value == nil)
}

@Test func sleepScore() {
    let sleep = json(#"{"sleepTimeSeconds":27120,"sleepScores":{"overall":{"value":85,"qualifierKey":"GOOD"}}}"#)
    let s = builder().build(day: "2026-11-27", daily: nil, heartRate: nil, sleep: sleep, now: Date())
    #expect(s.reading(.sleepScore).compact == "85")
    #expect(s.reading(.sleepScore).detail == "85 (Good) · 7h 32m asleep")
}

@Test func calendarDayUsesZone() {
    let instant = ISO8601DateFormatter().date(from: "2026-11-26T14:30:00Z")!
    #expect(calendarDay(instant, timeZone: melbourne) == "2026-11-27")
    #expect(calendarDay(instant, timeZone: TimeZone(identifier: "UTC")!) == "2026-11-26")
}

@Test func barSegmentsFollowSelection() {
    let daily = json(#"{"totalSteps":12,"bodyBatteryMostRecentValue":50}"#)
    let s = builder().build(day: "d", daily: daily, heartRate: nil, sleep: nil, now: Date())
    let segments = barSegments(s, stats: [.steps, .bodyBattery, .sleepScore])
    #expect(segments.map(\.1) == ["12", "50", "—"])
    #expect(barSegments(nil, stats: [.steps]).map(\.1) == ["—"])
}

@Test func partialIntensityIsMissing() {
    let s = builder().build(day: "d", daily: json(#"{"moderateIntensityMinutes":10,"vigorousIntensityMinutes":null}"#),
                            heartRate: nil, sleep: nil, now: Date())
    #expect(s.reading(.intensityMinutes).value == nil)
    let zero = builder().build(day: "d", daily: json(#"{"moderateIntensityMinutes":0,"vigorousIntensityMinutes":0}"#),
                               heartRate: nil, sleep: nil, now: Date())
    #expect(zero.reading(.intensityMinutes).value == 0)
}

@Test func dayArithmeticIsDSTSafe() {
    // Melbourne daylight saving starts 2026-10-04 (a 23-hour day).
    #expect(previousDay("2026-10-05", timeZone: melbourne) == "2026-10-04")
    #expect(previousDay("2026-10-04", timeZone: melbourne) == "2026-10-03")
    #expect(previousDay("2026-03-01", timeZone: melbourne) == "2026-02-28")
    #expect(calendarDay(endOfDay("2026-10-04", timeZone: melbourne)!, timeZone: melbourne) == "2026-10-04")
    #expect(calendarDay(endOfDay("2026-10-04", timeZone: melbourne)!.addingTimeInterval(1), timeZone: melbourne)
        == "2026-10-05")
    #expect(previousDay("nonsense") == nil)
    #expect(endOfDay("2026-13-40") == nil)
    #expect(endOfDay("2026-02-30") == nil)
}

@Test func heartRateWindowReachesBackPastMidnight() {
    // 00:05 in Melbourne on 27 Nov 2026; yesterday's samples run to 23:59.
    let midnight = startOfDay("2026-11-27", timeZone: melbourne)!
    let ms = { (d: Date) in Int(d.timeIntervalSince1970 * 1000) }
    let yesterday = json(#"{"heartRateValues":[[\#(ms(midnight.addingTimeInterval(-40 * 60))),50],[\#(ms(midnight.addingTimeInterval(-20 * 60))),60],[\#(ms(midnight.addingTimeInterval(-60))),70]]}"#)
    let today = json(#"{"heartRateValues":[[\#(ms(midnight.addingTimeInterval(4 * 60))),80]]}"#)
    let now = midnight.addingTimeInterval(5 * 60)
    let s = builder(window: 30).build(day: "2026-11-27", daily: nil, heartRate: today, sleep: nil,
                                      now: now, previousHeartRate: yesterday)
    // Window (23:34, 00:04] → 60, 70 (yesterday) and 80 (today); 23:20 is outside.
    #expect(s.reading(.heartRate).value == 70)
    #expect(!s.reading(.heartRate).detail.contains("yesterday"))
    // With nothing today yet, the window ends at yesterday's last sample and says so.
    let fallback = builder(window: 30).build(day: "2026-11-27", daily: nil, heartRate: nil, sleep: nil,
                                             now: now, previousHeartRate: yesterday)
    // Window (23:29, 23:59] → 60, 70.
    #expect(fallback.reading(.heartRate).value == 65)
    #expect(fallback.reading(.heartRate).detail.contains("yesterday"))
}

@Test func sharedArchiveMetrics() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: root.appendingPathComponent("tests/metric-fixtures.json"))
    let fixtures = try #require(JSONSerialization.jsonObject(with: data) as? [JSONObject])
    for fixture in fixtures {
        let expected = try #require(fixture["expected"] as? JSONObject)
        let snapshot = builder().build(day: "2026-10-01", daily: fixture["daily"] as? JSONObject,
                                       heartRate: nil, sleep: fixture["sleep"] as? JSONObject, now: Date())
        for (stat, key) in [(StatKind.steps, "steps"), (.restingHeartRate, "resting_hr_bpm"),
                            (.stress, "stress"), (.sleepScore, "sleep_score")] {
            #expect(snapshot.reading(stat).value == (expected[key] as? Double))
        }
    }
}
