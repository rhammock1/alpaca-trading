import SwiftUI
import UserNotifications
import Observation

/// Which tab is showing. A notification tap sets it to Activity.
@MainActor
@Observable
final class AppRouter {
    static let shared = AppRouter(initialTab: MainTabs.initialTab)

    var tab: MainTabs.TabID

    init(initialTab: MainTabs.TabID) {
        tab = initialTab
    }

    func handleNotificationTap() {
        tab = .activity
    }
}

@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await PushManager.shared.didRegister(tokenData: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        // Retried at the next foreground; nothing to show the owner.
        PushManager.shared.didFailToRegister()
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        await MainActor.run { AppRouter.shared.handleNotificationTap() }
    }
}
