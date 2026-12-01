import HealthKit

struct QuantityMetric {
    let identifier: HKQuantityTypeIdentifier
    let unit: HKUnit
    let unitLabel: String

    var type: HKQuantityType { HKQuantityType(identifier) }
}

enum HealthMetrics {
    static let quantities: [QuantityMetric] = [
        QuantityMetric(identifier: .stepCount, unit: .count(), unitLabel: "count"),
        QuantityMetric(identifier: .activeEnergyBurned, unit: .kilocalorie(), unitLabel: "kcal"),
        QuantityMetric(identifier: .heartRate, unit: .count().unitDivided(by: .minute()), unitLabel: "bpm"),
        QuantityMetric(identifier: .restingHeartRate, unit: .count().unitDivided(by: .minute()), unitLabel: "bpm"),
        QuantityMetric(identifier: .heartRateVariabilitySDNN, unit: .secondUnit(with: .milli), unitLabel: "ms"),
        QuantityMetric(identifier: .bodyMass, unit: .gramUnit(with: .kilo), unitLabel: "kg"),
        QuantityMetric(identifier: .vo2Max, unit: HKUnit(from: "ml/kg*min"), unitLabel: "ml/kg/min"),
    ]

    static let sleep = HKCategoryType(.sleepAnalysis)
    static let workouts = HKWorkoutType.workoutType()

    static var sampleTypes: [HKSampleType] {
        quantities.map(\.type) + [sleep, workouts]
    }

    static func name(of type: HKSampleType) -> String {
        if type == workouts { return "workout" }
        let rawValue = type.identifier
            .replacingOccurrences(of: "HKQuantityTypeIdentifier", with: "")
            .replacingOccurrences(of: "HKCategoryTypeIdentifier", with: "")
        return rawValue.prefix(1).lowercased() + rawValue.dropFirst()
    }

    static func sleepStage(_ rawValue: Int) -> String {
        switch HKCategoryValueSleepAnalysis(rawValue: rawValue) {
        case .inBed: "inBed"
        case .awake: "awake"
        case .asleepCore: "asleepCore"
        case .asleepDeep: "asleepDeep"
        case .asleepREM: "asleepREM"
        default: "asleepUnspecified"
        }
    }

    static func activityName(_ activity: HKWorkoutActivityType) -> String {
        switch activity {
        case .running: "running"
        case .walking: "walking"
        case .hiking: "hiking"
        case .cycling: "cycling"
        case .swimming: "swimming"
        case .rowing: "rowing"
        case .elliptical: "elliptical"
        case .yoga: "yoga"
        case .functionalStrengthTraining: "functionalStrengthTraining"
        case .traditionalStrengthTraining: "traditionalStrengthTraining"
        case .highIntensityIntervalTraining: "highIntensityIntervalTraining"
        case .coreTraining: "coreTraining"
        case .dance: "dance"
        case .climbing: "climbing"
        default: "other\(activity.rawValue)"
        }
    }
}
