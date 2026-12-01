import HealthKit
import Observation
import os
import UIKit

@Observable
final class HealthSync {
    static let shared = HealthSync()

    private static let backfillDays = 90
    private static let batchLimit = 1000
    private static let authorizedKey = "healthAuthorizationRequested"
    private static let backfillStartKey = "backfillStart"
    private static let lastSyncKey = "lastSync"
    nonisolated private static let logger = Logger(subsystem: "com.xxczaki.WicekHealth", category: "sync")

    @ObservationIgnored private let store = HKHealthStore()
    @ObservationIgnored private let defaults = UserDefaults.standard
    @ObservationIgnored private var isObserving = false
    @ObservationIgnored private var syncRequested = false

    private(set) var isSyncing = false
    private(set) var lastSync = UserDefaults.standard.object(forKey: lastSyncKey) as? Date
    private(set) var lastUploadCount = 0
    private(set) var lastError: String?

    func requestAuthorization() async {
        do {
            try await store.requestAuthorization(toShare: [], read: Set(HealthMetrics.sampleTypes))
            defaults.set(true, forKey: Self.authorizedKey)
            startObserving()
            await sync()
        } catch {
            lastError = error.localizedDescription
        }
    }

    func startObserving() {
        guard HKHealthStore.isHealthDataAvailable(),
              defaults.bool(forKey: Self.authorizedKey),
              !isObserving
        else { return }
        isObserving = true

        for type in HealthMetrics.sampleTypes {
            let query = HKObserverQuery(sampleType: type, predicate: nil) { _, completionHandler, error in
                guard error == nil else {
                    completionHandler()
                    return
                }
                nonisolated(unsafe) let finish = completionHandler
                Task { @MainActor in
                    await HealthSync.shared.sync()
                    finish()
                }
            }
            store.execute(query)
            store.enableBackgroundDelivery(for: type, frequency: .hourly) { _, error in
                if let error {
                    Self.logger.error("Background delivery failed: \(error.localizedDescription)")
                }
            }
        }
    }

    func sync() async {
        guard defaults.bool(forKey: Self.authorizedKey) else {
            lastError = "Allow Health access first."
            return
        }
        guard let endpoint = URL(string: defaults.string(forKey: "endpoint") ?? ""),
              endpoint.scheme == "https"
        else {
            lastError = "Set an https endpoint first."
            return
        }
        if isSyncing {
            syncRequested = true
            return
        }

        isSyncing = true
        let backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "health-sync")
        defer {
            isSyncing = false
            UIApplication.shared.endBackgroundTask(backgroundTask)
        }

        do {
            let uploader = Uploader(endpoint: endpoint, deviceKey: try DeviceKey.loadOrCreate())
            var uploadedCount = 0
            repeat {
                syncRequested = false
                for type in HealthMetrics.sampleTypes {
                    uploadedCount += try await syncSamples(of: type, with: uploader)
                }
            } while syncRequested

            lastUploadCount = uploadedCount
            lastError = nil
            lastSync = .now
            defaults.set(lastSync, forKey: Self.lastSyncKey)
        } catch let error as HKError where error.code == .errorDatabaseInaccessible {
            Self.logger.info("Health data is locked, syncing after the next unlock")
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func syncSamples(of type: HKSampleType, with uploader: Uploader) async throws -> Int {
        let anchorKey = "anchor.\(type.identifier)"
        let predicate = HKQuery.predicateForSamples(withStart: backfillStart, end: nil)
        var anchor = loadAnchor(forKey: anchorKey)
        var uploadedCount = 0

        while true {
            let descriptor = HKAnchoredObjectQueryDescriptor(
                predicates: [.sample(type: type, predicate: predicate)],
                anchor: anchor,
                limit: Self.batchLimit
            )
            let result = try await descriptor.result(for: store)
            let samples = result.addedSamples.compactMap(UploadSample.init)
            let deleted = result.deletedObjects.map(\.uuid.uuidString)

            if !samples.isEmpty || !deleted.isEmpty {
                try await uploader.send(UploadBatch(samples: samples, deleted: deleted))
                uploadedCount += samples.count
            }
            anchor = result.newAnchor
            saveAnchor(result.newAnchor, forKey: anchorKey)

            if result.addedSamples.count + result.deletedObjects.count < Self.batchLimit {
                return uploadedCount
            }
        }
    }

    private var backfillStart: Date {
        if let stored = defaults.object(forKey: Self.backfillStartKey) as? Date {
            return stored
        }
        let start = Calendar.current.date(byAdding: .day, value: -Self.backfillDays, to: .now) ?? .now
        defaults.set(start, forKey: Self.backfillStartKey)
        return start
    }

    private func loadAnchor(forKey key: String) -> HKQueryAnchor? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: data)
    }

    private func saveAnchor(_ anchor: HKQueryAnchor, forKey key: String) {
        let data = try? NSKeyedArchiver.archivedData(withRootObject: anchor, requiringSecureCoding: true)
        defaults.set(data, forKey: key)
    }
}
