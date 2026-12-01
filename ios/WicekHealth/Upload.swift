import Foundation
import HealthKit

enum UploadError: LocalizedError {
    case status(Int)

    var errorDescription: String? {
        switch self {
        case .status(401): "The server rejected this device. Is its key in health.deviceKeys?"
        case .status(404): "The server has no health endpoint yet."
        case .status(let code): "Upload failed with HTTP \(code)."
        }
    }
}

struct Uploader {
    static let audience = "wicek-health"

    let endpoint: URL
    let deviceKey: DeviceKey

    func send(_ batch: UploadBatch) async throws {
        let body = try JSONEncoder().encode(batch)
        let token = try deviceKey.signedToken(audience: Self.audience, body: body)

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let (_, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw UploadError.status(status) }
    }
}

struct UploadBatch: Encodable {
    let samples: [UploadSample]
    let deleted: [String]
}

enum MetadataValue: Encodable {
    case number(Double)
    case text(String)

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .number(let value): try container.encode(value)
        case .text(let value): try container.encode(value)
        }
    }
}

struct UploadSample: Encodable {
    let uuid: String
    let type: String
    let start: String
    let end: String
    let value: Double?
    let unit: String?
    let label: String?
    let source: String
    let metadata: [String: MetadataValue]?

    private enum CodingKeys: String, CodingKey {
        case uuid, type, start, end, value, unit, label, source, metadata
    }

    init?(_ sample: HKSample) {
        uuid = sample.uuid.uuidString
        type = HealthMetrics.name(of: sample.sampleType)
        start = sample.startDate.formatted(.iso8601)
        end = sample.endDate.formatted(.iso8601)
        source = String(sample.sourceRevision.source.name.prefix(200))

        switch sample {
        case let quantitySample as HKQuantitySample:
            guard let metric = HealthMetrics.quantities.first(where: { $0.type == quantitySample.quantityType })
            else { return nil }
            value = quantitySample.quantity.doubleValue(for: metric.unit)
            unit = metric.unitLabel
            label = nil
            metadata = nil
        case let categorySample as HKCategorySample:
            value = nil
            unit = nil
            label = HealthMetrics.sleepStage(categorySample.value)
            metadata = nil
        case let workout as HKWorkout:
            value = workout.duration
            unit = "s"
            label = HealthMetrics.activityName(workout.workoutActivityType)
            metadata = Self.workoutDetails(workout)
        default:
            return nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(uuid, forKey: .uuid)
        try container.encode(type, forKey: .type)
        try container.encode(start, forKey: .start)
        try container.encode(end, forKey: .end)
        try container.encode(value, forKey: .value)
        try container.encode(unit, forKey: .unit)
        try container.encode(label, forKey: .label)
        try container.encode(source, forKey: .source)
        try container.encode(metadata, forKey: .metadata)
    }

    private static func workoutDetails(_ workout: HKWorkout) -> [String: MetadataValue]? {
        var details: [String: MetadataValue] = [:]
        if let energy = workout.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity() {
            details["activeEnergyKcal"] = .number(energy.doubleValue(for: .kilocalorie()))
        }
        let distanceTypes: [HKQuantityTypeIdentifier] = [.distanceWalkingRunning, .distanceCycling, .distanceSwimming]
        for identifier in distanceTypes {
            if let distance = workout.statistics(for: HKQuantityType(identifier))?.sumQuantity() {
                details["distanceMeters"] = .number(distance.doubleValue(for: .meter()))
                break
            }
        }
        return details.isEmpty ? nil : details
    }
}
