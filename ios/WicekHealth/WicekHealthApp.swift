import SwiftUI

@main
struct WicekHealthApp: App {
    @UIApplicationDelegateAdaptor private var appDelegate: AppDelegate
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView(sync: HealthSync.shared)
                .background(KeyboardDismissal())
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await HealthSync.shared.sync() }
            }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        HealthSync.shared.startObserving()
        return true
    }
}
