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
