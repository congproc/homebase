import Foundation
import Observation

public struct HostRuntimeState: Identifiable, Sendable {
    public var id: String { host.hostId }
    public var host: RegisteredHost
    public var connection: HostConnectionState = .connecting
    public var identity: HostIdentity?
    public var summary: HostSummary?
    public var summaryAt: Date?
    public var status: HostStatus?
    public var statusAt: Date?
    public var aiLimits: AiLimitsResponse?
    public var power: PowerResponse?
    public var machine: MachineCapability?
    /// Per-process mutation token held strictly in memory (never written to disk).
    public var liveToken: String?
    public var isCachedOnly: Bool = false

    public var canMutate: Bool {
        connection.isOnline && !isCachedOnly && liveToken != nil
    }

    public func hasCapability(_ name: String) -> Bool {
        if let caps = identity?.capabilities {
            return caps.contains(name)
        }
        if let features = status?.features, let flag = features[name] {
            return flag.on
        }
        return true
    }
}

/// Multi-host coordinator launching immediately from local cache and polling each host independently.
@MainActor
@Observable
public final class FleetCoordinator {
    public private(set) var hostStates: [String: HostRuntimeState] = [:]
    public private(set) var hostOrder: [String] = []
    public var selectedHostId: String?
    public private(set) var cacheStats: OfflineCacheStats
    public private(set) var lastErrorBanner: String?

    public let cache: OfflineCacheStore
    public let api: HostAPIClient
    public let keychain: KeychainStoring

    private var summaryTasks: [String: Task<Void, Never>] = [:]
    private var detailPollTask: Task<Void, Never>?
    private var isAppActive: Bool = true
    private let staleThresholdSeconds: TimeInterval = 60

    public init(
        cache: OfflineCacheStore = OfflineCacheStore(),
        api: HostAPIClient = HostAPIClient(),
        keychain: KeychainStoring = AppleKeychainStore()
    ) {
        self.cache = cache
        self.api = api
        self.keychain = keychain
        self.cacheStats = cache.stats()
        hydrateFromLocalCache()
    }

    public var orderedHosts: [HostRuntimeState] {
        hostOrder.compactMap { hostStates[$0] }
    }

    public var selectedHost: HostRuntimeState? {
        guard let selectedHostId else { return nil }
        return hostStates[selectedHostId]
    }

    /// Immediate offline-first startup: load saved registry and last sanitized snapshots synchronously.
    private func hydrateFromLocalCache() {
        let savedHosts = cache.loadHosts()
        hostOrder = savedHosts.map(\.hostId)
        for host in savedHosts {
            var runtime = HostRuntimeState(host: host)
            if let cachedSummary = cache.loadSummary(hostId: host.hostId) {
                runtime.summary = cachedSummary.summary
                runtime.summaryAt = Date(timeIntervalSince1970: Double(cachedSummary.savedAtMs) / 1000)
                runtime.isCachedOnly = true
            }
            if let cachedStatus = cache.loadStatus(hostId: host.hostId) {
                runtime.status = cachedStatus.status
                runtime.statusAt = Date(timeIntervalSince1970: Double(cachedStatus.savedAtMs) / 1000)
                runtime.isCachedOnly = true
            }
            if let asOf = runtime.statusAt ?? runtime.summaryAt {
                runtime.connection = .stale(asOf: asOf)
            }
            hostStates[host.hostId] = runtime
        }
        if selectedHostId == nil {
            selectedHostId = hostOrder.first
        }
        cacheStats = cache.stats()
    }

    // MARK: - Lifecycle & Independent Polling

    public func setAppActive(_ active: Bool) {
        isAppActive = active
        if active {
            startFleetPolling()
            if let id = selectedHostId { startDetailPolling(hostId: id) }
        } else {
            stopAllPolling()
        }
    }

    public func startFleetPolling() {
        guard isAppActive else { return }
        for hostId in hostOrder {
            startSummaryPoll(for: hostId)
        }
    }

    public func stopAllPolling() {
        for task in summaryTasks.values { task.cancel() }
        summaryTasks.removeAll()
        detailPollTask?.cancel()
        detailPollTask = nil
    }

    public func selectHost(_ hostId: String?) {
        selectedHostId = hostId
        detailPollTask?.cancel()
        detailPollTask = nil
        if let hostId, isAppActive {
            startDetailPolling(hostId: hostId)
        }
    }

    public func refreshAllNow() {
        for hostId in hostOrder {
            Task { await pollSummaryOnce(hostId: hostId) }
        }
        if let selectedHostId {
            Task { await pollDetailOnce(hostId: selectedHostId) }
        }
    }

    private func startSummaryPoll(for hostId: String) {
        summaryTasks[hostId]?.cancel()
        summaryTasks[hostId] = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pollSummaryOnce(hostId: hostId)
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    private func startDetailPolling(hostId: String) {
        detailPollTask?.cancel()
        detailPollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pollDetailOnce(hostId: hostId)
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    public func pollSummaryOnce(hostId: String) async {
        guard let runtime = hostStates[hostId] else { return }
        let host = runtime.host
        do {
            let env = try await api.fetchSummary(address: host.address, expectedHostId: host.hostId)
            let now = Date()
            var next = hostStates[hostId] ?? runtime
            next.summary = env.data
            next.summaryAt = now
            next.connection = .online
            next.isCachedOnly = false
            hostStates[hostId] = next

            cache.saveSummary(hostId: hostId, summary: env.data)
            cache.recordSample(
                hostId: hostId,
                sample: MetricSampleInput(
                    atMs: Int64(now.timeIntervalSince1970 * 1000),
                    cpu: env.data.cpu.percent,
                    memory: env.data.memory.percent,
                    disk: env.data.disk?.percent
                )
            )
            cacheStats = cache.stats()
        } catch let error as HostAPIError {
            handlePollError(error, hostId: hostId)
        } catch {
            handlePollError(.unreachable(error.localizedDescription), hostId: hostId)
        }
    }

    public func pollDetailOnce(hostId: String) async {
        guard let runtime = hostStates[hostId] else { return }
        let host = runtime.host
        do {
            async let identityReq = api.fetchIdentity(address: host.address)
            async let statusReq = api.fetchStatus(address: host.address, expectedHostId: host.hostId)

            let identity = try await identityReq
            guard identity.hostId == host.hostId else {
                handlePollError(.wrongHost(expected: host.hostId, actual: identity.hostId), hostId: hostId, observedName: identity.displayName)
                return
            }
            let statusEnv = try await statusReq
            let now = Date()

            var next = hostStates[hostId] ?? runtime
            next.identity = identity
            next.status = statusEnv.data
            next.statusAt = now
            next.liveToken = statusEnv.data.token
            next.connection = .online
            next.isCachedOnly = false
            hostStates[hostId] = next

            cache.saveStatus(hostId: hostId, status: statusEnv.data)
            cache.recordSample(
                hostId: hostId,
                sample: MetricSampleInput(
                    atMs: statusEnv.data.at,
                    cpu: statusEnv.data.cpu,
                    memory: statusEnv.data.memory.percent,
                    disk: statusEnv.data.disk.map { $0.total > 0 ? (Double($0.used) / Double($0.total)) * 100 : 0 },
                    power: statusEnv.data.energy?.available == true ? statusEnv.data.energy?.watts : nil,
                    energyWh: statusEnv.data.energy?.available == true ? statusEnv.data.energy?.today : nil
                )
            )
            cacheStats = cache.stats()

            // Optional capability-driven secondary fetches isolated per endpoint.
            if identity.capabilities.contains("ai") {
                if let aiEnv = try? await api.fetchAiLimits(address: host.address, expectedHostId: host.hostId) {
                    hostStates[hostId]?.aiLimits = aiEnv.data
                }
            }
            if identity.capabilities.contains("services") || identity.capabilities.contains("power") {
                if let pwEnv = try? await api.fetchPower(address: host.address, expectedHostId: host.hostId) {
                    hostStates[hostId]?.power = pwEnv.data
                }
            }
            if identity.capabilities.contains("power") {
                if let machineEnv = try? await api.fetchMachineCapability(address: host.address, expectedHostId: host.hostId) {
                    hostStates[hostId]?.machine = machineEnv.data
                }
            }
        } catch let error as HostAPIError {
            handlePollError(error, hostId: hostId)
        } catch {
            handlePollError(.unreachable(error.localizedDescription), hostId: hostId)
        }
    }

    private func handlePollError(_ error: HostAPIError, hostId: String, observedName: String? = nil) {
        guard var next = hostStates[hostId] else { return }
        next.liveToken = nil
        next.isCachedOnly = true

        switch error {
        case .unauthorized:
            // Immediately purge cached telemetry on detected 403 revocation.
            cache.purgeHost(hostId: hostId)
            next.summary = nil
            next.summaryAt = nil
            next.status = nil
            next.statusAt = nil
            next.aiLimits = nil
            next.power = nil
            next.connection = .unauthorized
            cacheStats = cache.stats()

        case .wrongHost(let expected, let actual):
            next.connection = .identityChanged(
                expectedHostId: expected,
                observedHostId: actual ?? "unknown",
                observedDisplayName: observedName
            )

        case .incompatible(let code):
            next.connection = .incompatible(statusCode: code)

        case .unreachable(let reason):
            if let asOf = next.statusAt ?? next.summaryAt, Date().timeIntervalSince(asOf) > staleThresholdSeconds {
                next.connection = .stale(asOf: asOf)
            } else {
                next.connection = .unreachable(reason: reason)
            }

        case .invalidEndpoint:
            next.connection = .unreachable(reason: error.localizedDescription)

        case .serverError(let reason):
            next.connection = .unreachable(reason: reason)
        }

        hostStates[hostId] = next
    }

    // MARK: - Discovery, Registration, Identity Pinning & Transfer

    public func verifyHost(addressInput: String) async throws -> (address: String, identity: HostIdentity) {
        let defaultTailnet = orderedHosts.compactMap {
            FleetAddressValidator.tailnetSuffix(of: $0.host.address.split(separator: ":").first.map(String.init) ?? "")
        }.first
        let normalized = try FleetAddressValidator.validateTailnetAddress(addressInput, defaultTailnet: defaultTailnet)
        let identity = try await api.fetchIdentity(address: normalized)
        return (normalized, identity)
    }

    public func verifyPairingInput(_ raw: String) async throws -> (address: String, identity: HostIdentity) {
        let payload = try PairingParser.parse(raw)
        let liveIdentity = try await api.fetchIdentity(address: payload.address)
        guard liveIdentity.hostId == payload.hostId else {
            throw HostAPIError.wrongHost(expected: payload.hostId, actual: liveIdentity.hostId)
        }
        return (payload.address, liveIdentity)
    }

    public func registerVerifiedHost(address: String, identity: HostIdentity, label: String? = nil) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        var hosts = cache.loadHosts()
        if let idx = hosts.firstIndex(where: { $0.hostId == identity.hostId }) {
            hosts[idx].address = address
            hosts[idx].displayName = identity.displayName
            if let label { hosts[idx].label = label }
        } else {
            let entry = RegisteredHost(
                address: address,
                hostId: identity.hostId,
                displayName: identity.displayName,
                label: label,
                addedAt: nowMs
            )
            hosts.append(entry)
            hostOrder.append(entry.hostId)
            var runtime = HostRuntimeState(host: entry)
            runtime.identity = identity
            hostStates[entry.hostId] = runtime
        }
        cache.saveHosts(hosts)
        cacheStats = cache.stats()
        startSummaryPoll(for: identity.hostId)
        if selectedHostId == nil {
            selectHost(identity.hostId)
        }
    }

    public func trustNewIdentity(for oldHostId: String, newHostId: String, newDisplayName: String?) {
        guard let oldRuntime = hostStates[oldHostId] else { return }
        cache.purgeHost(hostId: oldHostId)
        var hosts = cache.loadHosts()
        hosts.removeAll { $0.hostId == oldHostId }
        let updated = RegisteredHost(
            address: oldRuntime.host.address,
            hostId: newHostId,
            displayName: newDisplayName ?? oldRuntime.host.displayName,
            label: oldRuntime.host.label,
            addedAt: oldRuntime.host.addedAt
        )
        hosts.append(updated)
        cache.saveHosts(hosts)

        summaryTasks[oldHostId]?.cancel()
        summaryTasks.removeValue(forKey: oldHostId)
        hostStates.removeValue(forKey: oldHostId)
        hostOrder = hosts.map(\.hostId)
        hostStates[newHostId] = HostRuntimeState(host: updated)
        if selectedHostId == oldHostId { selectedHostId = newHostId }
        cacheStats = cache.stats()
        startSummaryPoll(for: newHostId)
    }

    public func renameHost(hostId: String, label: String?) {
        var hosts = cache.loadHosts()
        guard let idx = hosts.firstIndex(where: { $0.hostId == hostId }) else { return }
        let clean = label?.trimmingCharacters(in: .whitespacesAndNewlines)
        hosts[idx].label = (clean?.isEmpty ?? true) ? nil : String(clean!.prefix(64))
        cache.saveHosts(hosts)
        hostStates[hostId]?.host = hosts[idx]
    }

    public func removeHost(hostId: String) {
        summaryTasks[hostId]?.cancel()
        summaryTasks.removeValue(forKey: hostId)
        cache.purgeHost(hostId: hostId)
        try? keychain.delete(account: "host:\(hostId)")

        var hosts = cache.loadHosts()
        hosts.removeAll { $0.hostId == hostId }
        cache.saveHosts(hosts)
        hostOrder = hosts.map(\.hostId)
        hostStates.removeValue(forKey: hostId)
        if selectedHostId == hostId { selectHost(hostOrder.first) }
        cacheStats = cache.stats()
    }

    public func exportRegistryJSON() throws -> String {
        try RegistryTransfer.exportJSON(hosts: cache.loadHosts(), preferredOrigin: cache.preferredOrigin())
    }

    public func importRegistryJSON(_ rawJSON: String) throws -> RegistryImportPlan {
        let current = cache.loadHosts()
        let plan = try RegistryTransfer.planImport(rawJSON: rawJSON, currentHosts: current)
        let merged = RegistryTransfer.applyImport(currentHosts: current, plan: plan)
        cache.saveHosts(merged)
        if let pref = plan.preferredOrigin { cache.setPreferredOrigin(pref) }
        hostOrder = merged.map(\.hostId)
        for host in merged where hostStates[host.hostId] == nil {
            hostStates[host.hostId] = HostRuntimeState(host: host)
            startSummaryPoll(for: host.hostId)
        }
        cacheStats = cache.stats()
        return plan
    }

    // MARK: - Online-Only Mutations (Zero Offline Queue / Replay)

    public func runHostAction(hostId: String, kind: String, id: String, action: String) async throws -> String {
        guard let runtime = hostStates[hostId], runtime.canMutate, let token = runtime.liveToken else {
            throw HostAPIError.unreachable("Host is offline — actions are disabled until reconnected.")
        }
        let result = try await api.postAction(
            address: runtime.host.address,
            hostId: runtime.host.hostId,
            token: token,
            kind: kind,
            id: id,
            action: action
        )
        await pollDetailOnce(hostId: hostId)
        return result.output ?? "Action completed."
    }

    public func runMachinePowerAction(hostId: String, action: String, password: String) async throws -> String {
        guard let runtime = hostStates[hostId], runtime.canMutate, let token = runtime.liveToken else {
            throw HostAPIError.unreachable("Host is offline — power controls are disabled.")
        }
        let result = try await api.postMachineAction(
            address: runtime.host.address,
            hostId: runtime.host.hostId,
            token: token,
            action: action,
            password: password
        )
        return result.output ?? "\(action.capitalized) requested."
    }

    // MARK: - Cache Maintenance

    public func clearOfflineHistory() {
        cache.clearHistory()
        cacheStats = cache.stats()
    }

    public func clearAllOfflineCache() {
        cache.clearAllCachedTelemetry()
        for id in hostOrder {
            if hostStates[id]?.isCachedOnly == true {
                hostStates[id]?.summary = nil
                hostStates[id]?.status = nil
            }
        }
        cacheStats = cache.stats()
    }

    public func updateRetention(_ settings: OfflineRetentionSettings) {
        cache.updateRetention(settings)
        cacheStats = cache.stats()
    }
}
