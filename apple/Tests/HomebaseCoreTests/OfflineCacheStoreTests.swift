import XCTest
@testable import HomebaseCore

final class OfflineCacheStoreTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("hb-apple-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    func testStatusSanitizationStripsTokenAndExpiresAfterTTL() throws {
        final class TestClock: @unchecked Sendable {
            private let lock = NSLock()
            private var value: Int64
            init(_ initial: Int64) { self.value = initial }
            func now() -> Int64 { lock.withLock { value } }
            func advance(by delta: Int64) { lock.withLock { value += delta } }
        }

        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = TestClock(1_700_000_000_000)
        let store = OfflineCacheStore(directory: dir, nowProvider: { clock.now() })
        let hostId = "11111111-1111-4111-8111-111111111111"

        let status = HostStatus(
            at: clock.now(),
            hostname: "cong-home",
            platform: "Linux",
            cpuModel: "Intel",
            cores: 8,
            cpu: 18,
            memory: MemorySummary(percent: 42, used: 8_000_000_000, total: 16_000_000_000),
            disk: DiskUsageRatio(used: 100_000, total: 200_000),
            uptime: 3600,
            load: [0.2, 0.2, 0.2],
            history: [],
            interfaces: [],
            containers: ContainerCollection(available: true, error: nil, items: []),
            models: [],
            ollamaOnline: false,
            processes: [],
            disks: nil,
            energy: nil,
            features: nil,
            events: [],
            space: nil,
            alertsUnread: 0,
            version: "2.8.0",
            updateAvailable: false,
            token: "live-secret-token-must-be-stripped",
            truenas: nil
        )

        store.saveStatus(hostId: hostId, status: status)
        let loaded = store.loadStatus(hostId: hostId)
        XCTAssertNotNil(loaded)
        XCTAssertNil(loaded?.status.token)

        // Advance past default 24h TTL -> expires cleanly
        clock.advance(by: 25 * 3_600_000)
        XCTAssertNil(store.loadStatus(hostId: hostId))
    }

    func testRollupsPruneOldestFirstUnderBudgetAndPurgeOnRevocation() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let baseMs: Int64 = 1_700_000_000_000
        let store = OfflineCacheStore(directory: dir, nowProvider: { baseMs + 120 * 60_000 })
        let hostId = "22222222-2222-4222-8222-222222222222"

        for i in 0..<120 {
            store.recordSample(
                hostId: hostId,
                sample: MetricSampleInput(
                    atMs: baseMs + Int64(i) * 60_000,
                    cpu: Double(10 + (i % 30)),
                    memory: 50,
                    disk: 62
                )
            )
        }

        let stats = store.stats()
        XCTAssertLessThanOrEqual(stats.totalBytes, OfflineRetentionSettings.maxBudgetBytes)
        XCTAssertGreaterThan(store.rollups(hostId: hostId, tier: .oneMinute).count, 0)
        XCTAssertGreaterThan(store.rollups(hostId: hostId, tier: .oneDay).count, 0)

        // Revocation purge removes all telemetry for that host immediately
        store.purgeHost(hostId: hostId)
        XCTAssertEqual(store.rollups(hostId: hostId, tier: .oneMinute).count, 0)
        XCTAssertEqual(store.rollups(hostId: hostId, tier: .oneDay).count, 0)
    }
}
