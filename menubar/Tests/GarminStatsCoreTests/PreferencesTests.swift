import Foundation
import Testing
@testable import GarminStatsCore

/// Runs `body` with an empty preferences domain that is removed afterwards.
func withScratchDefaults(_ body: (UserDefaults) -> Void) {
    let name = "org.garmin-tracker.menubar.tests." + UUID().uuidString
    let defaults = UserDefaults(suiteName: name)!
    defer {
        defaults.removePersistentDomain(forName: name)
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Preferences/\(name).plist")
        try? FileManager.default.removeItem(at: file)
    }
    body(defaults)
}

@Test func defaultsShowFourStats() { withScratchDefaults { defaults in
    let prefs = Preferences.load(defaults)
    #expect(prefs.barStats == [.steps, .heartRate, .bodyBattery, .sleepScore])
    #expect(prefs.heartRateWindowMinutes == 30)
    #expect(prefs.refreshMinutes == 10)
    #expect(prefs.showIcons)
    #expect(!prefs.markUnusual)
    #expect(prefs.dashboardURL == nil)
} }

@Test func toggledStatsKeepCanonicalOrderAndPersist() { withScratchDefaults { defaults in
    var prefs = Preferences.load(defaults)
    prefs.setShown(.steps, false)
    prefs.setShown(.stress, true)
    prefs.setShown(.restingHeartRate, true)
    prefs.heartRateWindowMinutes = 60
    prefs.showIcons = false
    prefs.markUnusual = true
    prefs.dashboardURL = URL(string: "https://example.workers.dev")
    prefs.floatingWindow = true
    prefs.floatingLevel = .desktop
    prefs.floatingClear = true
    prefs.floatingLocked = true
    prefs.save(defaults)
    let loaded = Preferences.load(defaults)
    #expect(loaded.barStats == [.heartRate, .bodyBattery, .sleepScore, .restingHeartRate, .stress])
    #expect(loaded == prefs)
} }

@Test func toleratesUnknownAndInvalidStoredValues() { withScratchDefaults { defaults in
    let stored = #"{"barStats":["steps","future_metric"],"heartRateWindowMinutes":7,"refreshMinutes":1,"dashboardURL":"http://evil.example","floatingLevel":"sideways"}"#
    defaults.set(Data(stored.utf8), forKey: Preferences.storageKey)
    let prefs = Preferences.load(defaults)
    #expect(prefs.barStats == [.steps])
    #expect(prefs.heartRateWindowMinutes == 30)
    #expect(prefs.refreshMinutes == 10)
    #expect(prefs.dashboardURL == nil)
    #expect(prefs.floatingLevel == .onTop)
    #expect(!prefs.floatingWindow)
    defaults.set(Data("not json".utf8), forKey: Preferences.storageKey)
    #expect(Preferences.load(defaults) == Preferences())
} }

@Test func dashboardAddressRules() {
    #expect(Preferences.validDashboardURL(" https://a.workers.dev/ ") != nil)
    #expect(Preferences.validDashboardURL("http://127.0.0.1:8766") != nil)
    #expect(Preferences.validDashboardURL("http://example.com") == nil)
    #expect(Preferences.validDashboardURL("javascript:alert(1)") == nil)
    #expect(Preferences.validDashboardURL("") == nil)
}

@Test func keyValidation() {
    #expect(KeyStore.isPlausible("abcDEF123._~+/=-"))
    #expect(!KeyStore.isPlausible("short"))
    #expect(!KeyStore.isPlausible("has space inside"))
    #expect(!KeyStore.isPlausible("quote\"inside"))
    #expect(!KeyStore.isPlausible("line\nbreak"))
}

@Test func keychainRoundTrip() throws {
    // Uses a throwaway service name so the real key is never touched.
    let store = KeyStore(service: "org.garmin-tracker.menubar.tests." + UUID().uuidString)
    defer { store.delete() }
    #expect(store.lookup() == .missing)
    try store.save("  test-key-1234567890  ")
    #expect(store.read() == "test-key-1234567890")
    #expect(store.stillHolds("test-key-1234567890"))
    try store.save("test-key-replaced")
    #expect(store.read() == "test-key-replaced")
    #expect(!store.stillHolds("test-key-1234567890"))
    #expect(store.delete())
    #expect(store.lookup() == .missing)
    #expect(!store.stillHolds("test-key-replaced"))
    #expect(store.delete()) // already gone counts as removed
}
