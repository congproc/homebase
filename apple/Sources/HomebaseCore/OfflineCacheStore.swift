import Foundation

public enum RollupTier: String, Codable, CaseIterable, Sendable {
    case oneMinute = "1m"
    case fifteenMinutes = "15m"
    case oneHour = "1h"
    case oneDay = "1d"

    public var bucketMs: Int64 {
        switch self {
        case .oneMinute: return 60_000
        case .fifteenMinutes: return 900_000
        case .oneHour: return 3_600_000
        case .oneDay: return 86_400_000
        }
    }

    /// Pruning priority: oldest fine-grained history is evicted first.
    var pruneOrder: Int {
        switch self {
        case .oneMinute: return 0
        case .fifteenMinutes: return 1
        case .oneHour: return 2
        case .oneDay: return 3
        }
    }
}

public struct MetricAggregate: Codable, Equatable, Sendable {
    public var min: Double
    public var max: Double
    public var sum: Double
    public var count: Int

    public var mean: Double {
        count > 0 ? sum / Double(count) : 0
    }

    public init(initial value: Double) {
        self.min = value
        self.max = value
        self.sum = value
        self.count = 1
    }

    public mutating func merge(_ value: Double) {
        min = Swift.min(min, value)
        max = Swift.max(max, value)
        sum += value
        count += 1
    }
}

public struct MetricSampleInput: Sendable {
    public let atMs: Int64
    public let cpu: Double?
    public let memory: Double?
    public let disk: Double?
    public let power: Double?
    public let energyWh: Double?
    public let aiPeak: Double?

    public init(
        atMs: Int64,
        cpu: Double? = nil,
        memory: Double? = nil,
        disk: Double? = nil,
        power: Double? = nil,
        energyWh: Double? = nil,
        aiPeak: Double? = nil
    ) {
        self.atMs = atMs
        self.cpu = cpu
        self.memory = memory
        self.disk = disk
        self.power = power
        self.energyWh = energyWh
        self.aiPeak = aiPeak
    }
}

public struct RollupRecord: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(hostId)|\(tier.rawValue)|\(bucket)" }
    public let hostId: String
    public let tier: RollupTier
    public let bucket: Int64
    public var cpu: MetricAggregate?
    public var memory: MetricAggregate?
    public var disk: MetricAggregate?
    public var power: MetricAggregate?
    public var energyWh: MetricAggregate?
    public var aiPeak: MetricAggregate?
    public var updatedAt: Int64
}

public struct CachedSummaryRecord: Codable, Equatable, Sendable {
    public let hostId: String
    public let summary: HostSummary
    public let savedAtMs: Int64
    public let expiresAtMs: Int64
}

public struct CachedStatusRecord: Codable, Equatable, Sendable {
    public let hostId: String
    public let status: HostStatus
    public let savedAtMs: Int64
    public let expiresAtMs: Int64
}

public struct OfflineRetentionSettings: Codable, Equatable, Sendable {
    public static let minBudgetBytes: Int = 1 * 1024 * 1024
    public static let maxBudgetBytes: Int = 25 * 1024 * 1024
    public static let defaultBudgetBytes: Int = 25 * 1024 * 1024

    public var budgetBytes: Int
    public var snapshotTtlHours: Int
    public var keep1mHours: Int
    public var keep15mDays: Int
    public var keep1hDays: Int
    public var keep1dDays: Int

    public init(
        budgetBytes: Int = Self.defaultBudgetBytes,
        snapshotTtlHours: Int = 24,
        keep1mHours: Int = 24,
        keep15mDays: Int = 7,
        keep1hDays: Int = 30,
        keep1dDays: Int = 90
    ) {
        self.budgetBytes = min(Self.maxBudgetBytes, max(Self.minBudgetBytes, budgetBytes))
        self.snapshotTtlHours = min(168, max(1, snapshotTtlHours))
        self.keep1mHours = min(48, max(1, keep1mHours))
        self.keep15mDays = min(30, max(1, keep15mDays))
        self.keep1hDays = min(90, max(1, keep1hDays))
        self.keep1dDays = min(365, max(7, keep1dDays))
    }
}

public struct OfflineCacheStats: Equatable, Sendable {
    public let snapshotBytes: Int
    public let rollupBytes: Int
    public let totalBytes: Int
    public let budgetBytes: Int
    public let rollupCount: Int
    public let hostCount: Int
}

private struct PersistedOfflineState: Codable {
    var hosts: [RegisteredHost] = []
    var preferredOrigin: String?
    var retention: OfflineRetentionSettings = OfflineRetentionSettings()
    var summaries: [String: CachedSummaryRecord] = [:]
    var statuses: [String: CachedStatusRecord] = [:]
    var rollups: [String: RollupRecord] = [:]
}

/// App-private bounded <=25 MB offline cache store for Homebase Apple clients.
/// Persists only sanitized host snapshots and tiered metric rollups (never tokens, credentials, or logs).
public final class OfflineCacheStore: @unchecked Sendable {
    private let fileURL: URL
    private let lock = NSLock()
    private var state: PersistedOfflineState
    private let nowProvider: @Sendable () -> Int64

    public init(directory: URL? = nil, nowProvider: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        let baseDir: URL
        if let directory {
            baseDir = directory
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            baseDir = appSupport.appendingPathComponent("Homebase", isDirectory: true)
        }
        try? FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        self.fileURL = baseDir.appendingPathComponent("offline-cache.v1.json")
        self.nowProvider = nowProvider
        if let data = try? Data(contentsOf: fileURL),
           let decoded = try? JSONDecoder().decode(PersistedOfflineState.self, from: data) {
            self.state = decoded
        } else {
            self.state = PersistedOfflineState()
        }
    }

    // MARK: - Registry

    public func loadHosts() -> [RegisteredHost] {
        lock.lock()
        defer { lock.unlock() }
        return state.hosts
    }

    public func saveHosts(_ hosts: [RegisteredHost]) {
        lock.lock()
        defer { lock.unlock() }
        state.hosts = hosts
        persistLocked()
    }

    public func preferredOrigin() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return state.preferredOrigin
    }

    public func setPreferredOrigin(_ origin: String?) {
        lock.lock()
        defer { lock.unlock() }
        state.preferredOrigin = FleetAddressValidator.parseExactHttpsOrigin(origin)
        persistLocked()
    }

    // MARK: - Sanitized Snapshots

    public func saveSummary(hostId: String, summary: HostSummary) {
        lock.lock()
        defer { lock.unlock() }
        let now = nowProvider()
        let ttlMs = Int64(state.retention.snapshotTtlHours) * 3_600_000
        state.summaries[hostId] = CachedSummaryRecord(
            hostId: hostId,
            summary: summary,
            savedAtMs: now,
            expiresAtMs: now + ttlMs
        )
        enforceBudgetLocked(now: now)
        persistLocked()
    }

    public func loadSummary(hostId: String) -> CachedSummaryRecord? {
        lock.lock()
        defer { lock.unlock() }
        guard let record = state.summaries[hostId] else { return nil }
        if nowProvider() > record.expiresAtMs {
            state.summaries.removeValue(forKey: hostId)
            persistLocked()
            return nil
        }
        return record
    }

    public func saveStatus(hostId: String, status: HostStatus) {
        lock.lock()
        defer { lock.unlock() }
        let now = nowProvider()
        let ttlMs = Int64(state.retention.snapshotTtlHours) * 3_600_000
        // Always strip per-process mutation token and limit history/event sizes before persisting.
        let clean = status.sanitizedForOfflineCache()
        state.statuses[hostId] = CachedStatusRecord(
            hostId: hostId,
            status: clean,
            savedAtMs: now,
            expiresAtMs: now + ttlMs
        )
        enforceBudgetLocked(now: now)
        persistLocked()
    }

    public func loadStatus(hostId: String) -> CachedStatusRecord? {
        lock.lock()
        defer { lock.unlock() }
        guard let record = state.statuses[hostId] else { return nil }
        if nowProvider() > record.expiresAtMs {
            state.statuses.removeValue(forKey: hostId)
            persistLocked()
            return nil
        }
        return record
    }

    // MARK: - Tiered Metric Rollups

    public func recordSample(hostId: String, sample: MetricSampleInput) {
        lock.lock()
        defer { lock.unlock() }
        let now = nowProvider()
        for tier in RollupTier.allCases {
            let bucket = (sample.atMs / tier.bucketMs) * tier.bucketMs
            let key = "\(hostId)|\(tier.rawValue)|\(bucket)"
            var record = state.rollups[key] ?? RollupRecord(
                hostId: hostId,
                tier: tier,
                bucket: bucket,
                cpu: nil,
                memory: nil,
                disk: nil,
                power: nil,
                energyWh: nil,
                aiPeak: nil,
                updatedAt: now
            )
            mergeOpt(&record.cpu, sample.cpu)
            mergeOpt(&record.memory, sample.memory)
            mergeOpt(&record.disk, sample.disk)
            mergeOpt(&record.power, sample.power)
            mergeOpt(&record.energyWh, sample.energyWh)
            mergeOpt(&record.aiPeak, sample.aiPeak)
            record.updatedAt = now
            state.rollups[key] = record
        }
        enforceBudgetLocked(now: now)
        persistLocked()
    }

    public func rollups(hostId: String, tier: RollupTier) -> [RollupRecord] {
        lock.lock()
        defer { lock.unlock() }
        return state.rollups.values
            .filter { $0.hostId == hostId && $0.tier == tier }
            .sorted { $0.bucket < $1.bucket }
    }

    // MARK: - Revocation, Retention & Clearing

    /// Immediately purges all cached snapshots and metric rollups for a host (e.g. on 403 revocation or identity change).
    public func purgeHost(hostId: String) {
        lock.lock()
        defer { lock.unlock() }
        state.summaries.removeValue(forKey: hostId)
        state.statuses.removeValue(forKey: hostId)
        state.rollups = state.rollups.filter { $0.value.hostId != hostId }
        persistLocked()
    }

    public func clearHistory() {
        lock.lock()
        defer { lock.unlock() }
        state.rollups.removeAll()
        persistLocked()
    }

    public func clearAllCachedTelemetry() {
        lock.lock()
        defer { lock.unlock() }
        state.summaries.removeAll()
        state.statuses.removeAll()
        state.rollups.removeAll()
        persistLocked()
    }

    public func retention() -> OfflineRetentionSettings {
        lock.lock()
        defer { lock.unlock() }
        return state.retention
    }

    public func updateRetention(_ next: OfflineRetentionSettings) {
        lock.lock()
        defer { lock.unlock() }
        state.retention = OfflineRetentionSettings(
            budgetBytes: next.budgetBytes,
            snapshotTtlHours: next.snapshotTtlHours,
            keep1mHours: next.keep1mHours,
            keep15mDays: next.keep15mDays,
            keep1hDays: next.keep1hDays,
            keep1dDays: next.keep1dDays
        )
        enforceBudgetLocked(now: nowProvider())
        persistLocked()
    }

    public func stats() -> OfflineCacheStats {
        lock.lock()
        defer { lock.unlock() }
        let encoder = JSONEncoder()
        let summaryBytes = (try? encoder.encode(state.summaries).count) ?? 0
        let statusBytes = (try? encoder.encode(state.statuses).count) ?? 0
        let snapshotBytes = summaryBytes + statusBytes
        let rollupBytes = (try? encoder.encode(state.rollups).count) ?? 0
        return OfflineCacheStats(
            snapshotBytes: snapshotBytes,
            rollupBytes: rollupBytes,
            totalBytes: snapshotBytes + rollupBytes,
            budgetBytes: state.retention.budgetBytes,
            rollupCount: state.rollups.count,
            hostCount: state.hosts.count
        )
    }

    // MARK: - Internal Budget Enforcement

    private func mergeOpt(_ aggregate: inout MetricAggregate?, _ value: Double?) {
        guard let value, value.isFinite else { return }
        if aggregate == nil {
            aggregate = MetricAggregate(initial: value)
        } else {
            aggregate?.merge(value)
        }
    }

    private func cutoff(for tier: RollupTier, now: Int64) -> Int64 {
        let r = state.retention
        switch tier {
        case .oneMinute: return now - Int64(r.keep1mHours) * 3_600_000
        case .fifteenMinutes: return now - Int64(r.keep15mDays) * 86_400_000
        case .oneHour: return now - Int64(r.keep1hDays) * 86_400_000
        case .oneDay: return now - Int64(r.keep1dDays) * 86_400_000
        }
    }

    private func enforceBudgetLocked(now: Int64) {
        // 1. Remove expired snapshots and rollups outside retention windows.
        state.summaries = state.summaries.filter { $0.value.expiresAtMs >= now }
        state.statuses = state.statuses.filter { $0.value.expiresAtMs >= now }
        state.rollups = state.rollups.filter { $0.value.bucket >= cutoff(for: $0.value.tier, now: now) }

        // 2. Measure actual JSON byte size and prune oldest history first until within budget.
        let encoder = JSONEncoder()
        let snapshotBytes = ((try? encoder.encode(state.summaries).count) ?? 0)
            + ((try? encoder.encode(state.statuses).count) ?? 0)
        var rollupBytes = (try? encoder.encode(state.rollups).count) ?? 0
        let budget = state.retention.budgetBytes

        if snapshotBytes + rollupBytes > budget, !state.rollups.isEmpty {
            let sortedKeys = state.rollups.values
                .sorted { lhs, rhs in
                    if lhs.tier.pruneOrder != rhs.tier.pruneOrder {
                        return lhs.tier.pruneOrder < rhs.tier.pruneOrder
                    }
                    return lhs.bucket < rhs.bucket
                }
                .map(\.id)

            for key in sortedKeys {
                guard snapshotBytes + rollupBytes > budget else { break }
                if let removed = state.rollups.removeValue(forKey: key) {
                    let est = ((try? encoder.encode(removed).count) ?? 0) + key.utf8.count + 4
                    rollupBytes = max(0, rollupBytes - est)
                }
            }
        }
    }

    private func persistLocked() {
        guard let data = try? JSONEncoder().encode(state) else { return }
        try? data.write(to: fileURL, options: [.atomic])
    }
}
