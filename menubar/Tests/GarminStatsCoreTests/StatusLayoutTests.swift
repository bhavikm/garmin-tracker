import Foundation
import Testing
@testable import GarminStatsCore

@Test func notchBudgetUsesRightEdgeEvenForHiddenItems() {
    let budget = StatusLayout.imageBudget(rightEdge: 1330, safeLeft: 1138)
    #expect(budget == 156)
    #expect(budget + 16 == 172)
    #expect(StatusLayout.imageBudget(rightEdge: 1120, safeLeft: 1138) == 0)
    #expect(StatusLayout.imageBudget(rightEdge: -40, safeLeft: -232) == budget)
}

@Test func reducingCrowdedBarPreservesLiveAndWarning() {
    let parts: [(String?, String)] = [("steps", "1234"), ("ecg", "75"), ("sleep", "84"),
                                      ("exclamationmark.triangle", "")]
    let one = StatusLayout.reduced(parts, liveSymbol: "ecg")
    #expect(one.map(\.1) == ["1234", "75", ""])
    let two = StatusLayout.reduced(one, liveSymbol: "ecg")
    #expect(two.map(\.1) == ["75", ""])
    #expect(StatusLayout.reduced(two, liveSymbol: "ecg").isEmpty)
    let labels = StatusLayout.reduced([(nil, "Steps 300"), (nil, "Live 80")], liveSymbol: "ecg")
    #expect(labels.map(\.1) == ["Live 80"])
    #expect(parts.count == 4)
}
