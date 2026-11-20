import Foundation
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

extension DeviceEnvironment {
    /// Compile-time: Apple answers BadDeviceToken (and the server prunes the device) if this doesn't match the
    /// build's `aps-environment` entitlement.
    static var forBuild: DeviceEnvironment {
        #if DEBUG
        .sandbox
        #else
        .production
        #endif
    }
}

/// The two OS calls, injectable for tests.
struct PushSystem: Sendable {
    let authorize: @MainActor @Sendable () async -> Bool
    let register: @MainActor @Sendable () -> Void

    static let live = PushSystem(
        authorize: {
            let options: UNAuthorizationOptions = [.alert, .sound, .badge]
            return (try? await UNUserNotificationCenter.current().requestAuthorization(options: options)) ?? false
        },
        register: {
            #if canImport(UIKit)
            UIApplication.shared.registerForRemoteNotifications()
            #endif
        })
}

/// Decides when to ask for permission and when to POST the device token. The token is never logged.
///
/// A "token|environment" marker in UserDefaults records the last successful POST, so an unchanged token isn't
/// re-posted. A failed POST leaves the marker alone and is retried on each foreground until it succeeds.
@MainActor
final class PushManager {
    static let markerKey = "registeredDevice"
    static let shared = PushManager()

    /// POSTs a device; returns true on success. Set at launch to use the saved server (false when none).
    var poster: @MainActor (String, DeviceEnvironment) async -> Bool

    /// The saved server's base URL, read at post time. Part of the marker so a new server learns the device.
    var server: @MainActor () -> String? = { nil }

    private let defaults: UserDefaults
    private let environment: DeviceEnvironment
    private let system: PushSystem
    private var started = false
    private var token: String?
    private var settledMarker: String?
    private var posting = false
    private var registrationFailed = false

    init(
        defaults: UserDefaults = .standard,
        environment: DeviceEnvironment = .forBuild,
        poster: @escaping @MainActor (String, DeviceEnvironment) async -> Bool = { _, _ in false },
        system: PushSystem = .live
    ) {
        self.defaults = defaults
        self.environment = environment
        self.poster = poster
        self.system = system
    }

    nonisolated static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    /// Call once setup is complete (address and token saved). Asks for permission, then registers.
    func start() async {
        guard !started else { return }
        started = true
        if await system.authorize() { system.register() }
        // A previously granted launch gets its token from `register`; nothing else to do here.
    }

    func didRegister(tokenData: Data) async {
        token = Self.hex(tokenData)
        registrationFailed = false
        await syncIfNeeded()
    }

    /// The OS couldn't register; try again at the next foreground (not immediately, so no hot loop).
    func didFailToRegister() {
        registrationFailed = true
    }

    func appBecameActive() async {
        if registrationFailed, started {
            registrationFailed = false
            system.register()
        }
        await syncIfNeeded()
    }

    /// After Setup or Settings save a (possibly different) server: register again and post to the new server now.
    func settingsChanged() async {
        if started { system.register() }
        await syncIfNeeded()
    }

    /// True once this launch's device token has been posted to the saved server (or was posted on an earlier launch).
    var isRegistered: Bool {
        guard let marker else { return false }
        return settledMarker == marker
    }

    private var marker: String? {
        token.map { "\($0)|\(environment.rawValue)|\(server() ?? "")" }
    }

    private func syncIfNeeded() async {
        guard !posting else { return }
        posting = true
        defer { posting = false }
        // Loops so a token (or server) that changed during a post is posted without waiting for the next foreground.
        while let token, let marker, settledMarker != marker {
            if defaults.string(forKey: Self.markerKey) == marker {
                settledMarker = marker
                return
            }
            guard await poster(token, environment) else { return }
            defaults.set(marker, forKey: Self.markerKey)
            settledMarker = marker
        }
    }
}

/// The Settings "Push" row: whether alerts can reach this phone.
enum PushStatus: Equatable, Sendable {
    case registered
    case notificationsOff
    case notYetRegistered

    /// Notifications turned off in iOS Settings wins; otherwise registered once the server has this device's token.
    init(authorization: UNAuthorizationStatus, registered: Bool) {
        switch authorization {
        case .denied:
            self = .notificationsOff
        case .authorized, .provisional, .ephemeral:
            self = registered ? .registered : .notYetRegistered
        case .notDetermined:
            self = .notYetRegistered
        @unknown default:
            self = registered ? .registered : .notYetRegistered
        }
    }

    var text: String {
        switch self {
        case .registered: "Registered"
        case .notificationsOff: "Notifications off"
        case .notYetRegistered: "Not yet registered"
        }
    }

    var footer: String? {
        switch self {
        case .registered:
            nil
        case .notificationsOff:
            "Alerts can't show. Turn on notifications in iOS Settings → Apps → Swing Trader."
        case .notYetRegistered:
            "The app sends its push token to the trader when it can reach it. Open the app on WireGuard."
        }
    }

    /// Reads the OS authorization and the push manager's registration.
    @MainActor
    static func current(_ manager: PushManager = .shared) async -> PushStatus {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return PushStatus(authorization: settings.authorizationStatus, registered: manager.isRegistered)
    }
}
