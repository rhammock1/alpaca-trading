import XCTest
@testable import SwingTrader

@MainActor
final class PushTests: XCTestCase {
    private var defaults: UserDefaults!
    private var posts: [(String, DeviceEnvironment)] = []
    private var results: [Bool] = []
    private var authRequests = 0
    private var registerCalls = 0

    override func setUp() async throws {
        try await super.setUp()
        defaults = UserDefaults(suiteName: "PushTests-\(UUID().uuidString)")
        posts = []
        results = []
        authRequests = 0
        registerCalls = 0
    }

    private func makeManager(environment: DeviceEnvironment = .sandbox) -> PushManager {
        PushManager(
            defaults: defaults,
            environment: environment,
            poster: { [unowned self] token, env in
                self.posts.append((token, env))
                return self.results.isEmpty ? true : self.results.removeFirst()
            },
            system: PushSystem(
                authorize: { [unowned self] in self.authRequests += 1; return true },
                register: { [unowned self] in self.registerCalls += 1 }))
    }

    func testDeviceTokenHexFormatting() {
        XCTAssertEqual(PushManager.hex(Data([0x00, 0x0f, 0xa0, 0xff])), "000fa0ff")
        XCTAssertEqual(PushManager.hex(Data()), "")
    }

    func testEnvironmentFromBuildConfiguration() {
        #if DEBUG
        XCTAssertEqual(DeviceEnvironment.forBuild, .sandbox)
        #else
        XCTAssertEqual(DeviceEnvironment.forBuild, .production)
        #endif
    }

    func testDevicePostRetriesUntilSuccessOncePerLaunch() async {
        let push = makeManager()
        results = [false, false, true]
        await push.didRegister(tokenData: Data([1, 2, 3]))
        XCTAssertEqual(posts.count, 1)
        await push.appBecameActive()
        XCTAssertEqual(posts.count, 2)
        await push.appBecameActive()
        XCTAssertEqual(posts.count, 3)
        // Succeeded: no more posts this launch.
        await push.appBecameActive()
        await push.didRegister(tokenData: Data([1, 2, 3]))
        XCTAssertEqual(posts.count, 3)
        XCTAssertEqual(posts.last?.0, "010203")
        XCTAssertEqual(posts.last?.1, .sandbox)
    }

    func testUnchangedTokenIsNotRePosted() async {
        let first = makeManager()
        await first.didRegister(tokenData: Data([9, 9]))
        XCTAssertEqual(posts.count, 1)
        // Next launch, same token and environment.
        let second = makeManager()
        await second.didRegister(tokenData: Data([9, 9]))
        XCTAssertEqual(posts.count, 1)
        // Token changed.
        await second.didRegister(tokenData: Data([9, 8]))
        XCTAssertEqual(posts.count, 2)
        // Same token, different environment.
        let third = makeManager(environment: .production)
        await third.didRegister(tokenData: Data([9, 8]))
        XCTAssertEqual(posts.count, 3)
        XCTAssertEqual(posts.last?.1, .production)
    }

    func testFailedPostIsRetriedNextLaunch() async {
        results = [false]
        await makeManager().didRegister(tokenData: Data([5]))
        await makeManager().didRegister(tokenData: Data([5]))
        XCTAssertEqual(posts.count, 2)
    }

    func testAuthorizationOnlyAfterStart() async {
        let push = makeManager()
        await push.appBecameActive()
        XCTAssertEqual(authRequests, 0)
        await push.start()
        XCTAssertEqual(authRequests, 1)
        XCTAssertEqual(registerCalls, 1)
        await push.start()
        XCTAssertEqual(authRequests, 1)
    }

    func testTapRoutesToActivity() {
        let router = AppRouter(initialTab: .overview)
        router.handleNotificationTap()
        XCTAssertEqual(router.tab, .activity)
    }
}
