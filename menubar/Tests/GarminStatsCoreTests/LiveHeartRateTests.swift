import Foundation
import Testing
@testable import GarminStatsCore

@Test func parsesHeartRateMeasurementFormats() {
    // 8-bit value, no contact feature.
    #expect(HeartRateMeasurement.parse(Data([0x00, 72])) == HeartRateSample(bpm: 72, contact: nil))
    // 16-bit value with contact detected.
    #expect(HeartRateMeasurement.parse(Data([0x07, 0x2C, 0x01])) == HeartRateSample(bpm: 300, contact: true))
    // Contact supported but not detected.
    #expect(HeartRateMeasurement.parse(Data([0x04, 0])) == HeartRateSample(bpm: 0, contact: false))
    // Energy expended skipped, two RR intervals (1024 = 1 s, 512 = 0.5 s).
    let sample = HeartRateMeasurement.parse(Data([0x18, 60, 0x10, 0x00, 0x00, 0x04, 0x00, 0x02]))
    #expect(sample == HeartRateSample(bpm: 60, contact: nil, rrIntervals: [1, 0.5]))
    #expect(HeartRateMeasurement.parse(Data()) == nil)
    #expect(HeartRateMeasurement.parse(Data([0x01, 0x40])) == nil) // truncated 16-bit value
}

@Test func usableReadings() {
    #expect(HeartRateSample(bpm: 70, contact: nil).isUsable)
    #expect(HeartRateSample(bpm: 70, contact: true).isUsable)
    #expect(!HeartRateSample(bpm: 70, contact: false).isUsable)
    #expect(!HeartRateSample(bpm: 0, contact: nil).isUsable)
    #expect(!HeartRateSample(bpm: 400, contact: nil).isUsable)
}

let t0 = Date(timeIntervalSince1970: 1_800_000_000)

@Test func sessionStreamsAndFinishesOnTime() {
    var s = LiveHeartRateSession(start: t0, minutes: 15)
    #expect(s.barText(now: t0) == "…")
    s.found(name: "Forerunner", at: t0.addingTimeInterval(3))
    #expect(s.phase == .connecting)
    s.receive(HeartRateSample(bpm: 71, contact: true), at: t0.addingTimeInterval(5))
    #expect(s.phase == .streaming)
    #expect(s.liveBPM(now: t0.addingTimeInterval(6)) == 71)
    #expect(s.statusText(now: t0.addingTimeInterval(6), clock: { _ in "1:15" })
        == "Live heart rate: 71 bpm from Forerunner · until 1:15")
    let quiet = s.tick(now: t0.addingTimeInterval(10))
    #expect(!quiet)
    let changed = s.tick(now: t0.addingTimeInterval(15 * 60))
    #expect(changed)
    #expect(s.endReason == .finished)
    #expect(s.liveBPM(now: t0.addingTimeInterval(15 * 60)) == nil)
    s.receive(HeartRateSample(bpm: 90, contact: true), at: t0.addingTimeInterval(15 * 60 + 1))
    #expect(s.latest?.bpm == 71) // ignored after the end
}

@Test func sessionEndsWhenNothingBroadcasts() {
    var s = LiveHeartRateSession(start: t0, minutes: 30)
    s.tick(now: t0.addingTimeInterval(59))
    #expect(s.isActive)
    s.tick(now: t0.addingTimeInterval(60))
    #expect(s.endReason == .notFound)
    #expect(s.barText(now: t0.addingTimeInterval(61)) == "—")
}

@Test func signalLossRecoversOrEnds() {
    var s = LiveHeartRateSession(start: t0, minutes: 60)
    s.found(name: "Watch", at: t0)
    s.receive(HeartRateSample(bpm: 80, contact: true), at: t0.addingTimeInterval(1))
    s.tick(now: t0.addingTimeInterval(16)) // nothing for 15 s
    #expect(s.phase == .signalLost)
    #expect(s.barText(now: t0.addingTimeInterval(16)) == "—")
    s.found(name: nil, at: t0.addingTimeInterval(30))
    s.receive(HeartRateSample(bpm: 82, contact: true), at: t0.addingTimeInterval(31))
    #expect(s.liveBPM(now: t0.addingTimeInterval(31)) == 82)
    #expect(s.deviceName == "Watch")
    s.lostConnection(at: t0.addingTimeInterval(40))
    #expect(s.phase == .signalLost)
    s.tick(now: t0.addingTimeInterval(40 + 119))
    #expect(s.isActive)
    s.tick(now: t0.addingTimeInterval(40 + 120))
    #expect(s.endReason == .signalLost)
}

@Test func notWornIsConnectedWithoutAReading() {
    var s = LiveHeartRateSession(start: t0, minutes: 15)
    s.receive(HeartRateSample(bpm: 0, contact: false), at: t0.addingTimeInterval(2))
    #expect(s.phase == .streaming)
    #expect(s.liveBPM(now: t0.addingTimeInterval(3)) == nil)
    #expect(s.barText(now: t0.addingTimeInterval(3)) == "—")
    s.receive(HeartRateSample(bpm: 0, contact: false), at: t0.addingTimeInterval(12))
    s.tick(now: t0.addingTimeInterval(20))
    #expect(s.phase == .streaming)
    #expect(s.statusText(now: t0.addingTimeInterval(20), clock: { _ in "x" })
        .contains("is the watch worn"))
}

@Test func stoppingAndFailedConnectionBeforeData() {
    var s = LiveHeartRateSession(start: t0, minutes: 15)
    s.found(name: "Strap", at: t0)
    s.lostConnection(at: t0.addingTimeInterval(2)) // failed before any data: search again
    #expect(s.phase == .searching)
    s.end(.stopped, at: t0.addingTimeInterval(3))
    #expect(s.statusText(now: t0.addingTimeInterval(4), clock: { _ in "1:00" })
        == "Live heart rate ended at 1:00: Stopped")
    s.end(.bluetoothOff, at: t0.addingTimeInterval(5))
    #expect(s.endReason == .stopped) // first reason wins
}

@Test func sessionKeepsUsableReadingsOnly() {
    var s = LiveHeartRateSession(start: t0, minutes: 15)
    s.receive(HeartRateSample(bpm: 70, contact: true), at: t0.addingTimeInterval(1))
    s.receive(HeartRateSample(bpm: 0, contact: false), at: t0.addingTimeInterval(2))
    s.receive(HeartRateSample(bpm: 72, contact: nil), at: t0.addingTimeInterval(3))
    #expect(s.points.map(\.bpm) == [70, 72])
}

@Test func summaryWeightsTimeAndCapsGaps() {
    let points = [(0, 100), (1, 100), (2, 160), (3, 160), (63, 120), (64, 120)].map {
        LivePoint(at: t0.addingTimeInterval(TimeInterval($0.0)), bpm: $0.1)
    }
    let s = LiveSummary(points, maxHeartRate: 200)!
    #expect(s.minimum == 100 && s.maximum == 160)
    // Spans: 100×1, 100×1, 160×1, 160×5 (60 s gap capped), 120×1 → 11 s.
    #expect(s.measuredSeconds == 9)
    #expect(s.average == (100 + 100 + 160 + 160 * 5 + 120) / 9 + 0) // 142.2 → 142
    #expect(s.zoneSeconds == [0, 2, 1, 0, 6, 0]) // 100=Z1 (50%), 120=Z2, 160=Z4
    #expect(s.headline == "avg 142 · min 100 · max 160 bpm")
    #expect(LiveSummary([], maxHeartRate: 200) == nil)
    #expect(LiveSummary(points)?.zoneSeconds == nil)
    #expect(LiveSummary(points)?.zoneText == nil)
}

@Test func zonesFollowPercentOfMax() {
    #expect(LiveSummary.zone(99, maxHeartRate: 200) == 0)
    #expect(LiveSummary.zone(100, maxHeartRate: 200) == 1)
    #expect(LiveSummary.zone(139, maxHeartRate: 200) == 2)
    #expect(LiveSummary.zone(170, maxHeartRate: 200) == 4)
    #expect(LiveSummary.zone(210, maxHeartRate: 200) == 5)
    var points: [LivePoint] = []
    for i in 0..<200 { points.append(LivePoint(at: t0.addingTimeInterval(Double(i)), bpm: i < 100 ? 125 : 165)) }
    #expect(LiveSummary(points, maxHeartRate: 200)?.zoneText == "Z2 2m · Z4 2m")
}

@Test func floatingWindowFollowsTheSession() {
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    var session = LiveHeartRateSession(start: start, minutes: 15)
    #expect(session.showsFloating(now: start))
    #expect(session.floatingDetail(now: start, maxHeartRate: nil) == "Looking for a broadcasting watch…")
    session.found(name: "fenix 6", at: start)
    session.receive(HeartRateSample(bpm: 140, contact: true), at: start.addingTimeInterval(1))
    let now = start.addingTimeInterval(2)
    #expect(session.floatingDetail(now: now, maxHeartRate: nil) == "")
    #expect(session.floatingDetail(now: now, maxHeartRate: 185) == "Zone 3")
    #expect(session.floatingDetail(now: now, maxHeartRate: 300) == "Below Z1")
    session.receive(HeartRateSample(bpm: 150, contact: true), at: start.addingTimeInterval(3))
    session.end(.stopped, at: start.addingTimeInterval(4))
    #expect(session.floatingDetail(now: now, maxHeartRate: nil) == "Ended · avg 140 · max 150")
    // Lingers with the summary for a minute, then hides.
    #expect(session.showsFloating(now: start.addingTimeInterval(4 + 59)))
    #expect(!session.showsFloating(now: start.addingTimeInterval(4 + 60)))
}

@Test func slowConnectionIsGivenTime() {
    var s = LiveHeartRateSession(start: t0, minutes: 30)
    s.found(name: "fenix 6 Pro", at: t0.addingTimeInterval(13))
    // Still connecting well past the 60 s search limit (observed: ~55 s to connect).
    s.tick(now: t0.addingTimeInterval(90))
    #expect(s.phase == .connecting)
    s.tick(now: t0.addingTimeInterval(13 + 120))
    #expect(s.endReason == .notFound)

    // A reconnect after signal loss that never completes ends as signal lost.
    var r = LiveHeartRateSession(start: t0, minutes: 30)
    r.found(name: "Watch", at: t0)
    r.receive(HeartRateSample(bpm: 70, contact: true), at: t0.addingTimeInterval(1))
    r.lostConnection(at: t0.addingTimeInterval(10))
    r.found(name: "Watch", at: t0.addingTimeInterval(20))
    r.tick(now: t0.addingTimeInterval(10 + 119))
    #expect(r.phase == .connecting)
    r.tick(now: t0.addingTimeInterval(10 + 120))
    #expect(r.endReason == .signalLost)
}

@Test func repeatedReconnectAttemptsShareOneDeadline() {
    var s = LiveHeartRateSession(start: t0, minutes: 30)
    s.found(name: "Watch", at: t0)
    s.receive(HeartRateSample(bpm: 70, contact: true), at: t0.addingTimeInterval(1))
    // Connected but silent: stale after 15 s.
    let changed = s.tick(now: t0.addingTimeInterval(16))
    #expect(changed)
    #expect(s.phase == .signalLost)
    #expect(s.lostSince == t0.addingTimeInterval(1))
    // Several failed attempts do not restart the two minutes.
    for attempt in 0..<4 {
        let at = t0.addingTimeInterval(20 + Double(attempt) * 25)
        s.found(name: "Watch", at: at)
        s.lostConnection(at: at.addingTimeInterval(10))
    }
    s.tick(now: t0.addingTimeInterval(1 + 119))
    #expect(s.isActive)
    s.tick(now: t0.addingTimeInterval(1 + 120))
    #expect(s.endReason == .signalLost)

    // Readings resuming clears the deadline.
    var r = LiveHeartRateSession(start: t0, minutes: 30)
    r.found(name: "Watch", at: t0)
    r.receive(HeartRateSample(bpm: 70, contact: true), at: t0.addingTimeInterval(1))
    r.tick(now: t0.addingTimeInterval(16))
    r.receive(HeartRateSample(bpm: 72, contact: true), at: t0.addingTimeInterval(100))
    #expect(r.lostSince == nil)
    r.tick(now: t0.addingTimeInterval(200))
    #expect(r.phase == .signalLost) // stale again, with a fresh deadline
    r.tick(now: t0.addingTimeInterval(100 + 119))
    #expect(r.isActive)
}

@Test func chartLabelsDoNotOverlap() {
    // Far apart: unchanged.
    #expect(ChartLabels.place(high: 50, low: 10, gap: 14, bounds: 0...60) == (high: 50, low: 10))
    // Close together: pushed apart around their middle.
    #expect(ChartLabels.place(high: 32, low: 28, gap: 14, bounds: 0...60) == (high: 37, low: 23))
    // Near an edge: shifted back inside the bounds, still a full gap apart.
    #expect(ChartLabels.place(high: 59, low: 57, gap: 14, bounds: 7...53) == (high: 53, low: 39))
    #expect(ChartLabels.place(high: 3, low: 1, gap: 14, bounds: 7...53) == (high: 21, low: 7))
}
