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
        let gate = RateLimitGate()
        let service = StatsService(transport: fixture ?? URLSessionTransport(), gate: gate)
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
        // `--baselines` also fills the history cache (slowly, ~1.5 s per request) like the app.
        var baselines: [StatKind: Baseline] = [:]
        // Not while Garmin has asked to wait (the history requests use the same key).
        if args.contains("--baselines"), state.retryAt.map({ $0 <= Date() }) ?? true {
            let store = fixture == nil ? HistoryStore()
                : HistoryStore(url: FileManager.default.temporaryDirectory
                    .appendingPathComponent("garmin-stats-fixture-history-\(UUID().uuidString).json"))
            defer { if fixture != nil { store.delete() } }
            let history = HistoryService(store: store, transport: fixture ?? URLSessionTransport(),
                                         pause: fixture == nil ? .milliseconds(1500) : .zero, gate: gate)
            let due = HistoryService.due(await history.history(key: key), today: snapshot.day, now: Date(),
                                         timeZone: .current).count
            if due > 0 { fputs("Fetching \(due) past days…\n", stderr) }
            await history.update(key: key, today: snapshot.day)
            let days = await history.history(key: key)
            for kind in StatKind.allCases {
                baselines[kind] = Baseline.compute(kind, history: days, today: snapshot.day, timeZone: .current)
            }
        }
        for kind in StatKind.allCases {
            let marker = prefs.shows(kind) ? "*" : " "
            print("\(marker) \(kind.title): \(snapshot.reading(kind).detail)")
            if let line = builder.baselineText(kind, baselines[kind]) { print("      \(line)") }
        }
        return 0
    }
}
