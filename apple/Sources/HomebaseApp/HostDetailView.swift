#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public enum HostSection: String, CaseIterable, Identifiable {
    case overview = "Overview"
    case resources = "Resources"
    case ai = "AI Quotas"
    case storage = "Storage"
    case services = "Services"
    case power = "Power"

    public var id: String { rawValue }

    public var systemImage: String {
        switch self {
        case .overview: return "gauge.with.dots.needle.33percent"
        case .resources: return "cpu"
        case .ai: return "sparkles"
        case .storage: return "internaldrive"
        case .services: return "shippingbox"
        case .power: return "bolt.fill"
        }
    }
}

public struct HostDetailView: View {
    @Bindable var coordinator: FleetCoordinator
    public let hostId: String

    @State private var activeSection: HostSection = .overview
    @State private var feedbackMessage: String?

    public init(coordinator: FleetCoordinator, hostId: String) {
        self.coordinator = coordinator
        self.hostId = hostId
    }

    private var runtime: HostRuntimeState? {
        coordinator.hostStates[hostId]
    }

    private var visibleSections: [HostSection] {
        guard let runtime else { return [.overview] }
        return HostSection.allCases.filter { section in
            switch section {
            case .overview, .resources, .storage:
                return true
            case .ai:
                return runtime.hasCapability("ai")
            case .services:
                return runtime.hasCapability("services") || (runtime.status?.containers.items.isEmpty == false)
            case .power:
                return runtime.hasCapability("power") || runtime.hasCapability("energy")
            }
        }
    }

    public var body: some View {
        Group {
            if let runtime {
                VStack(spacing: 0) {
                    if runtime.isCachedOnly {
                        offlineBanner(runtime: runtime)
                    }

                    Picker("Section", selection: $activeSection) {
                        ForEach(visibleSections) { section in
                            Text(section.rawValue).tag(section)
                        }
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal)
                    .padding(.vertical, 10)

                    Divider()

                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            if let feedbackMessage {
                                HStack {
                                    Text(feedbackMessage)
                                        .font(.caption)
                                    Spacer()
                                    Button("Dismiss") { self.feedbackMessage = nil }
                                        .font(.caption.weight(.semibold))
                                }
                                .padding(10)
                                .background(HomebaseTheme.lime.opacity(0.16), in: RoundedRectangle(cornerRadius: 10))
                            }

                            switch activeSection {
                            case .overview:
                                HostOverviewSectionView(runtime: runtime)
                            case .resources:
                                HostResourcesSectionView(runtime: runtime)
                            case .ai:
                                AiQuotasSectionView(runtime: runtime)
                            case .storage:
                                StorageSectionView(runtime: runtime)
                            case .services:
                                ServicesSectionView(
                                    coordinator: coordinator,
                                    runtime: runtime,
                                    onFeedback: { feedbackMessage = $0 }
                                )
                            case .power:
                                PowerAndControlsSectionView(
                                    coordinator: coordinator,
                                    runtime: runtime,
                                    onFeedback: { feedbackMessage = $0 }
                                )
                            }
                        }
                        .padding()
                    }
                }
                .navigationTitle(runtime.host.title)
                .toolbar {
                    ToolbarItem {
                        Button {
                            Task { await coordinator.pollDetailOnce(hostId: hostId) }
                        } label: {
                            Label("Refresh", systemImage: "arrow.clockwise")
                        }
                    }
                }
                .task(id: hostId) {
                    coordinator.selectHost(hostId)
                    if !visibleSections.contains(activeSection) {
                        activeSection = .overview
                    }
                }
            } else {
                ContentUnavailableView("Host Not Found", systemImage: "exclamationmark.triangle")
            }
        }
    }

    private func offlineBanner(runtime: HostRuntimeState) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "wifi.slash")
                .foregroundStyle(HomebaseTheme.warn)
            Text("Offline read-only mode · last saved \(HomebaseFormat.relative(runtime.statusAt ?? runtime.summaryAt)). Controls are disabled.")
                .font(.caption)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(HomebaseTheme.warn.opacity(0.14))
    }
}
#endif
