import Foundation
import GarminStatsCore

/// One-shot fetch for checking an installation from Terminal.
enum PrintCommand {
    static func run() async -> Int32 {
        let prefs = Preferences.load(AppController.defaults)
        let fixture = FixtureTransport.fromEnvironment()
        let key = fixture == nil
            ? ProcessInfo.processInfo.environment["GARMIN_PERSONAL_API_KEY"] ?? KeyStore().read()
            : "fixture"
        let builder = AppController.builder(prefs)
        let service = StatsService(transport: fixture ?? URLSessionTransport())
        // `--day YYYY-MM-DD` checks a past day as it looked at the end of that day.
        var now = Date()
        let args = CommandLine.arguments
        if let index = args.firstIndex(of: "--day"), index + 1 < args.count {
            guard args[index + 1].range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil,
                  let end = endOfDay(args[index + 1]) else {
                fputs("Use --day YYYY-MM-DD\n", stderr)
                return 2
            }
            now = end
        }
        let state = await service.refresh(key: key, builder: builder, now: now, force: true)
        if let error = state.error {
            fputs("Error: \(error.message)\n", stderr)
            return 1
        }
        guard let snapshot = state.snapshot else { return 1 }
        let bar = barSegments(snapshot, stats: prefs.barStats)
            .map { "\($0.0.shortLabel) \($0.1)" }.joined(separator: "  ")
        print("Day: \(snapshot.day)")
        print("Menu bar: \(bar)")
        if let latest = snapshot.latestHeartRateSample {
            let sameDay = Calendar.current.isDate(latest, inSameDayAs: now)
            print("Newest heart-rate sample: \(latest.formatted(date: sameDay ? .omitted : .abbreviated, time: .shortened))")
        }
        for kind in StatKind.allCases {
            let marker = prefs.shows(kind) ? "*" : " "
            print("\(marker) \(kind.title): \(snapshot.reading(kind).detail)")
        }
        return 0
    }
}
