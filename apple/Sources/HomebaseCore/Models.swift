import Foundation

// MARK: - OpenAPI v1 Protocol Envelopes

public struct ProtocolVersion: Codable, Equatable, Sendable {
    public let version: Int
    public let min: Int

    public init(version: Int = 1, min: Int = 1) {
        self.version = version
        self.min = min
    }
}

public struct HostIdentity: Codable, Equatable, Sendable {
    public let hostId: String
    public let displayName: String
    public let agentVersion: String
    public let `protocol`: ProtocolVersion
    public let platform: String
    public let capabilities: [String]
    public let warnings: [String]
    public let time: Int64

    public init(
        hostId: String,
        displayName: String,
        agentVersion: String,
        protocol: ProtocolVersion = ProtocolVersion(),
        platform: String,
        capabilities: [String],
        warnings: [String] = [],
        time: Int64
    ) {
        self.hostId = hostId
        self.displayName = displayName
        self.agentVersion = agentVersion
        self.protocol = `protocol`
        self.platform = platform
        self.capabilities = capabilities
        self.warnings = warnings
        self.time = time
    }
}

public struct Envelope<T: Codable & Sendable>: Codable, Sendable {
    public let `protocol`: Int
    public let hostId: String?
    public let agentVersion: String?
    public let generatedAt: Int64
    public let data: T
}

public struct APIErrorBody: Codable, Equatable, Sendable {
    public let code: String
    public let message: String
}

public struct ErrorEnvelope: Codable, Equatable, Sendable {
    public let `protocol`: Int?
    public let hostId: String?
    public let error: APIErrorBody
}

// MARK: - Summary (GET /api/v1/summary)

public struct CPUSummary: Codable, Equatable, Sendable {
    public let percent: Double
}

public struct MemorySummary: Codable, Equatable, Sendable {
    public let percent: Double
    public let used: Int64
    public let total: Int64
}

public struct DiskSummary: Codable, Equatable, Sendable {
    public let percent: Double
    public let used: Int64
    public let total: Int64
    public let mount: String
}

public struct HostSummary: Codable, Equatable, Sendable {
    public let displayName: String
    public let uptime: Double
    public let cpu: CPUSummary
    public let memory: MemorySummary
    public let disk: DiskSummary?
}

// MARK: - Full Host Status (GET /api/v1/status)

public struct FeatureFlag: Codable, Equatable, Sendable {
    public let on: Bool
    public let detected: Bool
    public let forced: Bool
    public let reason: String
}

public struct MetricPoint: Codable, Equatable, Sendable, Identifiable {
    public var id: Int64 { at }
    public let at: Int64
    public let cpu: Double
    public let memory: Double
    public let download: Double?
    public let upload: Double?
    public let gpu: Double?
    public let vram: Double?
    public let power: Double?
}

public struct ProcessInfoItem: Codable, Equatable, Sendable, Identifiable {
    public var id: Int { pid }
    public let pid: Int
    public let name: String
    public let cpu: Double
    public let memory: Double
    public let elapsed: Double?
}

public struct ContainerItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { self.ID }
    public let ID: String
    public let Names: String
    public let Image: String
    public let State: String
    public let Status: String
    public let Ports: String?
}

public struct ContainerCollection: Codable, Equatable, Sendable {
    public let available: Bool
    public let error: String?
    public let items: [ContainerItem]
}

public struct DiskSmartInfo: Codable, Equatable, Sendable {
    public let state: String
    public let error: String?
    public let passed: Bool?
    public let temperature: Double?
    public let powerOnHours: Double?
    public let life: Double?
    public let warnings: [String]?
    public let level: String?
}

public struct DiskVolumeInfo: Codable, Equatable, Sendable, Identifiable {
    public var id: String { name + path }
    public let name: String
    public let path: String
    public let type: String
    public let fstype: String?
    public let size: Int64
    public let mounts: [String]
    public let used: Int64?
    public let total: Int64?
    public let percent: Double?
}

public struct DiskUsageRatio: Codable, Equatable, Sendable {
    public let used: Int64
    public let total: Int64
    public let percent: Double?

    public var resolvedPercent: Double {
        if let percent, percent.isFinite { return percent }
        return total > 0 ? (Double(used) / Double(total)) * 100 : 0
    }

    public init(used: Int64, total: Int64, percent: Double? = nil) {
        self.used = used
        self.total = total
        self.percent = percent
    }
}

public struct DiskItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { name }
    public let name: String
    public let path: String
    public let model: String?
    public let size: Int64
    public let transport: String?
    public let kind: String
    public let state: String?
    public let temperature: Double?
    public let system: Bool
    public let usage: DiskUsageRatio?
    public let volumes: [DiskVolumeInfo]
    public let smart: DiskSmartInfo?
}

public struct DiskCollection: Codable, Equatable, Sendable {
    public let available: Bool
    public let error: String?
    public let items: [DiskItem]
}

public struct SpaceAlertItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { mount }
    public let mount: String
    public let percent: Double
    public let level: String
    public let daysLeft: Double?
}

public struct EnergyLiveInfo: Codable, Equatable, Sendable {
    public let configured: Bool
    public let available: Bool?
    public let watts: Double?
    public let today: Double?
    public let month: Double?
    public let monthlyCost: Double?
    public let currency: String?
    public let error: String?
}

public struct HostEventItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(at)-\(message.prefix(24))" }
    public let message: String
    public let at: Int64
}

public struct OllamaModelItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { name }
    public let name: String
    public let size: Int64?
    public let size_vram: Int64?
}

public struct NetworkInterfaceItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(name)-\(address)" }
    public let name: String
    public let address: String
}

public struct TrueNasPoolInfo: Codable, Equatable, Sendable, Identifiable {
    public var id: String { name }
    public let name: String
    public let status: String
    public let healthy: Bool
    public let used: Int64
    public let total: Int64
    public let free: Int64
    public let percent: Double
}

public struct TrueNasMetadata: Codable, Equatable, Sendable {
    public let version: String?
    public let transport: String?
    public let pools: [TrueNasPoolInfo]?
}

public struct HostStatus: Codable, Equatable, Sendable {
    public let at: Int64
    public let hostname: String
    public let platform: String
    public let cpuModel: String?
    public let cores: Int
    public let cpu: Double
    public let memory: MemorySummary
    public let disk: DiskUsageRatio?
    public let uptime: Double
    public let load: [Double]
    public let history: [MetricPoint]
    public let interfaces: [NetworkInterfaceItem]
    public let containers: ContainerCollection
    public let models: [OllamaModelItem]
    public let ollamaOnline: Bool
    public let processes: [ProcessInfoItem]
    public let disks: DiskCollection?
    public let energy: EnergyLiveInfo?
    public let features: [String: FeatureFlag]?
    public let events: [HostEventItem]
    public let space: [SpaceAlertItem]?
    public let alertsUnread: Int?
    public let version: String?
    public let updateAvailable: Bool?
    /// Per-process mutation token; stripped before offline caching.
    public let token: String?
    public let truenas: TrueNasMetadata?

    public func sanitizedForOfflineCache() -> HostStatus {
        HostStatus(
            at: at,
            hostname: hostname,
            platform: platform,
            cpuModel: cpuModel,
            cores: cores,
            cpu: cpu,
            memory: memory,
            disk: disk,
            uptime: uptime,
            load: load,
            history: Array(history.suffix(60)),
            interfaces: interfaces,
            containers: containers,
            models: models,
            ollamaOnline: ollamaOnline,
            processes: Array(processes.prefix(10)),
            disks: disks,
            energy: energy,
            features: features,
            events: Array(events.prefix(15)),
            space: space,
            alertsUnread: alertsUnread,
            version: version,
            updateAvailable: updateAvailable,
            token: nil,
            truenas: truenas
        )
    }
}

// MARK: - AI Limits (GET /api/v1/ai/limits)

public struct AiLimitForecast: Codable, Equatable, Sendable {
    public let perHour: Double
    public let hitAt: Int64?
    public let willHitBeforeReset: Bool
}

public struct AiLimitWindow: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let group: String?
    public let windowMinutes: Int
    public let usedPercent: Double
    public let resetsAt: Int64?
    public let level: String
    public let forecast: AiLimitForecast?
}

public struct AiResetCreditItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let status: String
    public let count: Int?
    public let expiresAt: Int64?
}

public struct AiResetCredits: Codable, Equatable, Sendable {
    public let availableCount: Int
    public let items: [AiResetCreditItem]
}

public struct AgentLimits: Codable, Equatable, Sendable, Identifiable {
    public var id: String { agent }
    public let agent: String
    public let available: Bool
    public let source: String
    public let plan: String?
    public let asOf: Int64?
    public let stale: Bool
    public let level: String
    public let windows: [AiLimitWindow]
    public let extra: String?
    public let resetCredits: AiResetCredits?
    public let note: String?
}

public struct AiLimitsResponse: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let updatedAt: Int64?
    public let warnAt: [Double]
    public let agents: [AgentLimits]
}

// MARK: - Services & Power (GET /api/v1/power)

public struct HostedServiceItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let unit: String
    public let name: String
    public let description: String
    public let scope: String
    public let state: String
    public let subState: String
    public let bootEnabled: Bool
    public let preventSleep: Bool
    public let manual: Bool?
}

public struct SleepScheduleConfig: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let sleepTime: String
    public let wakeTime: String
    public let blockSsh: Bool
    public let blockTmux: Bool
}

public struct PowerResponse: Codable, Equatable, Sendable {
    public let installed: Bool
    public let serviceControl: Bool?
    public let config: SleepScheduleConfig
    public let timezone: String
    public let timerState: String
    public let lastOutcome: String
    public let services: [HostedServiceItem]
}

// MARK: - Machine Power (GET /api/v1/machine)

public struct MachineCapability: Codable, Equatable, Sendable {
    public let available: Bool?
    public let reboot: Bool?
    public let poweroff: Bool?
    public let note: String?
}

// MARK: - Host Connection State & Registry

public enum HostConnectionState: Equatable, Sendable {
    case connecting
    case online
    case stale(asOf: Date)
    case unreachable(reason: String)
    case unauthorized
    case incompatible(statusCode: Int?)
    case identityChanged(expectedHostId: String, observedHostId: String, observedDisplayName: String?)

    public var isOnline: Bool {
        if case .online = self { return true }
        return false
    }

    public var label: String {
        switch self {
        case .connecting: return "Connecting"
        case .online: return "Online"
        case .stale: return "Stale"
        case .unreachable: return "Unreachable"
        case .unauthorized: return "No Access"
        case .incompatible: return "Not Compatible"
        case .identityChanged: return "Identity Changed"
        }
    }
}

public struct RegisteredHost: Codable, Equatable, Sendable, Identifiable {
    public var id: String { hostId }
    public var address: String
    public var hostId: String
    public var displayName: String
    public var label: String?
    public var addedAt: Int64

    public var title: String {
        if let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return label
        }
        return displayName.isEmpty ? address : displayName
    }

    public init(address: String, hostId: String, displayName: String, label: String? = nil, addedAt: Int64) {
        self.address = address
        self.hostId = hostId
        self.displayName = displayName
        self.label = label
        self.addedAt = addedAt
    }
}
