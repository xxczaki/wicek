import HealthKit
import Observation
import os
import UIKit

@Observable
final class HealthSync {
    static let shared = HealthSync()

    private static let minimumUploadInterval: TimeInterval = 60 * 60
    private static let authorizedKey = "healthAuthorizationRequested"
    private static let lastSyncKey = "lastSync"
    nonisolated private static let logger = Logger(subsystem: "com.xxczaki.WicekHealth", category: "sync")

    @ObservationIgnored private let store = HKHealthStore()
    @ObservationIgnored private let defaults = UserDefaults.standard
    @ObservationIgnored private var isObserving = false

    private(set) var isSyncing = false
    private(set) var lastSync = UserDefaults.standard.object(forKey: lastSyncKey) as? Date
    private(set) var lastUploadBytes = 0
    private(set) var lastError: String?

    func requestAuthorization() async {
        do {
            try await store.requestAuthorization(toShare: [], read: HealthTypes.readTypes)
            defaults.set(true, forKey: Self.authorizedKey)
            startObserving()
            await sync(force: true)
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

        for type in HealthTypes.backgroundTriggers {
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

    func sync(force: Bool = false) async {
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
        if isSyncing { return }
        if !force, let lastSync, Date.now.timeIntervalSince(lastSync) < Self.minimumUploadInterval {
            return
        }

        isSyncing = true
        let backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "health-sync")
        defer {
            isSyncing = false
            UIApplication.shared.endBackgroundTask(backgroundTask)
        }

        do {
            let snapshot = try await SnapshotBuilder(store: store).build()
            let body = try JSONEncoder().encode(snapshot)
            try await Uploader(endpoint: endpoint, deviceKey: try DeviceKey.loadOrCreate()).send(body)

            lastUploadBytes = body.count
            lastError = nil
            lastSync = .now
            defaults.set(lastSync, forKey: Self.lastSyncKey)
        } catch let error as HKError where error.code == .errorDatabaseInaccessible {
            Self.logger.info("Health data is locked, uploading after the next unlock")
        } catch {
            lastError = error.localizedDescription
        }
    }
}
