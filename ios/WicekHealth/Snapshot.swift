import HealthKit

struct HealthSnapshot: Encodable {
    let generatedAt: String
    let timeZone: String
    let days: Int
    let profile: Profile
    let daily: [String: DailySeries]
    let events: [Event]
    let workouts: [Workout]

    struct Profile: Encodable {
        let dateOfBirth: String?
        let biologicalSex: String?
    }

    struct DailySeries: Encodable {
        let unit: String
        let aggregation: String
        let days: [String: [String: Double]]
    }

    struct Event: Encodable {
        let type: String
        let start: String
        let end: String
        let value: Int
        let source: String
    }

    struct Workout: Encodable {
        let activity: String
        let start: String
        let end: String
        let durationMinutes: Double
        let activeEnergyKcal: Double?
        let distanceKm: Double?
        let source: String
    }
}

struct SnapshotBuilder {
    static let days = 90

    let store: HKHealthStore

    private let timestampStyle = Date.ISO8601FormatStyle(timeZone: .current)
    private let dayStyle = Date.ISO8601FormatStyle(timeZone: .current).year().month().day()

    func build() async throws -> HealthSnapshot {
        let calendar = Calendar.current
        let end = Date.now
        let start = calendar.startOfDay(
            for: calendar.date(byAdding: .day, value: -(Self.days - 1), to: end) ?? end
        )
        let range = HKQuery.predicateForSamples(withStart: start, end: end)

        var daily: [String: HealthSnapshot.DailySeries] = [:]
        for identifier in HealthTypes.quantities {
            if let series = try await dailySeries(HKQuantityType(identifier), start: start, end: end) {
                daily[HealthTypes.name(of: identifier.rawValue)] = series
            }
        }

        var events: [HealthSnapshot.Event] = []
        for identifier in HealthTypes.categories {
            let descriptor = HKSampleQueryDescriptor(
                predicates: [.categorySample(type: HKCategoryType(identifier), predicate: range)],
                sortDescriptors: [SortDescriptor(\.startDate)]
            )
            for sample in try await descriptor.result(for: store) {
                events.append(HealthSnapshot.Event(
                    type: HealthTypes.name(of: identifier.rawValue),
                    start: sample.startDate.formatted(timestampStyle),
                    end: sample.endDate.formatted(timestampStyle),
                    value: sample.value,
                    source: sample.sourceRevision.source.name
                ))
            }
        }

        let workoutDescriptor = HKSampleQueryDescriptor(
            predicates: [.workout(range)],
            sortDescriptors: [SortDescriptor(\.startDate)]
        )
        let workouts = try await workoutDescriptor.result(for: store).map(workout)

        return HealthSnapshot(
            generatedAt: end.formatted(timestampStyle),
            timeZone: TimeZone.current.identifier,
            days: Self.days,
            profile: profile(),
            daily: daily,
            events: events,
            workouts: workouts
        )
    }

    private func dailySeries(_ type: HKQuantityType, start: Date, end: Date) async throws -> HealthSnapshot.DailySeries? {
        guard let unit = try? await store.preferredUnits(for: [type])[type] else { return nil }
        let isCumulative = type.aggregationStyle == .cumulative
        let descriptor = HKStatisticsCollectionQueryDescriptor(
            predicate: .quantitySample(type: type, predicate: HKQuery.predicateForSamples(withStart: start, end: end)),
            options: isCumulative ? .cumulativeSum : [.discreteMin, .discreteAverage, .discreteMax],
            anchorDate: start,
            intervalComponents: DateComponents(day: 1)
        )

        var days: [String: [String: Double]] = [:]
        for statistics in try await descriptor.result(for: store).statistics() {
            let values: [String: Double?] = isCumulative
                ? ["sum": statistics.sumQuantity()?.doubleValue(for: unit)]
                : [
                    "min": statistics.minimumQuantity()?.doubleValue(for: unit),
                    "avg": statistics.averageQuantity()?.doubleValue(for: unit),
                    "max": statistics.maximumQuantity()?.doubleValue(for: unit),
                ]
            let present = values.compactMapValues { $0.map(rounded) }
            if !present.isEmpty {
                days[statistics.startDate.formatted(dayStyle)] = present
            }
        }

        guard !days.isEmpty else { return nil }
        return HealthSnapshot.DailySeries(
            unit: unit.unitString,
            aggregation: isCumulative ? "sum" : "min/avg/max",
            days: days
        )
    }

    private func workout(_ workout: HKWorkout) -> HealthSnapshot.Workout {
        let energy = workout.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity()
        let distance = [HKQuantityTypeIdentifier.distanceWalkingRunning, .distanceCycling, .distanceSwimming]
            .lazy
            .compactMap { workout.statistics(for: HKQuantityType($0))?.sumQuantity() }
            .first

        return HealthSnapshot.Workout(
            activity: HealthTypes.activityName(workout.workoutActivityType),
            start: workout.startDate.formatted(timestampStyle),
            end: workout.endDate.formatted(timestampStyle),
            durationMinutes: rounded(workout.duration / 60),
            activeEnergyKcal: energy.map { rounded($0.doubleValue(for: .kilocalorie())) },
            distanceKm: distance.map { rounded($0.doubleValue(for: .meterUnit(with: .kilo))) },
            source: workout.sourceRevision.source.name
        )
    }

    private func profile() -> HealthSnapshot.Profile {
        let birthday = (try? store.dateOfBirthComponents()).flatMap { components -> String? in
            guard let year = components.year, let month = components.month, let day = components.day else { return nil }
            return String(format: "%04d-%02d-%02d", year, month, day)
        }
        let sex: String? = switch (try? store.biologicalSex())?.biologicalSex {
        case .female: "female"
        case .male: "male"
        case .other: "other"
        default: nil
        }
        return HealthSnapshot.Profile(dateOfBirth: birthday, biologicalSex: sex)
    }

    private func rounded(_ value: Double) -> Double {
        (value * 100).rounded() / 100
    }
}
