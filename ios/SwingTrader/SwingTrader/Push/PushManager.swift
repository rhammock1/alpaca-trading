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

    private let defaults: UserDefaults
    private let environment: DeviceEnvironment
    private let system: PushSystem
    private var started = false
    private var token: String?
    private var settledMarker: String?
    private var posting = false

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
        await syncIfNeeded()
    }

    func appBecameActive() async {
        await syncIfNeeded()
    }

    private var marker: String? {
        token.map { "\($0)|\(environment.rawValue)" }
    }

    private func syncIfNeeded() async {
        guard let token, let marker, settledMarker != marker, !posting else { return }
        if defaults.string(forKey: Self.markerKey) == marker {
            settledMarker = marker
            return
        }
        posting = true
        defer { posting = false }
        if await poster(token, environment) {
            defaults.set(marker, forKey: Self.markerKey)
            settledMarker = marker
        }
    }
}
