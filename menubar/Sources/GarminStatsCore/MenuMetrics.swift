import Foundation

public extension StatKind {
    var dailyTitle: String {
        switch self {
        case .heartRate: "Average heart rate"
        case .bodyBattery: "Body Battery high"
        case .stress: "Average stress"
        default: title
        }
    }

    var headline: String {
        switch self {
        case .heartRate: "Avg HR"
        case .bodyBattery: "BB high"
        case .restingHeartRate: "Resting HR"
        case .stress: "Avg stress"
        case .intensityMinutes: "Intensity"
        case .activeCalories: "Active kcal"
        case .floors: "Floors"
        default: title
        }
    }

    func withUnit(_ text: String) -> String {
        guard text != StatReading.missing else { return text }
        switch self {
        case .heartRate, .restingHeartRate: return text + " bpm"
        case .activeCalories: return text + " kcal"
        case .intensityMinutes: return text + " min"
        default: return text
        }
    }
}

public extension SnapshotBuilder {
    func dailyValue(_ kind: StatKind, entry: HistoryDay?) -> String {
        let value = kind == .heartRate ? entry?.averageHeartRate : entry?.metrics.value(kind)
        guard let value else { return StatReading.missing }
        return kind == .distance ? distance(value) : kind.withUnit(integer(value))
    }

    /// Short enough for the second line. The full explanation is in the tooltip.
    func menuRange(_ kind: StatKind, _ baseline: Baseline?) -> String? {
        guard kind != .heartRate, let baseline else { return nil }
        guard baseline.isAvailable, let median = baseline.median,
              let low = baseline.low, let high = baseline.high else {
            return "Building baseline (\(baseline.observations) of \(Baseline.minimumDays) days)"
        }
        let format: (Double) -> String = kind == .distance ? distance : integer
        let prefix = kind == .bodyBattery ? "Usual high" : "Usual"
        return "\(prefix) \(format(median)) · \(format(low))–\(format(high))"
    }
}
