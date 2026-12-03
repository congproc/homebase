#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public struct FleetOverviewView: View {
    @Bindable var coordinator: FleetCoordinator
    let onSelectHost: (String) -> Void
    let onAddHost: () -> Void
    let onOpenBackup: () -> Void

    @State private var renamingHost: RegisteredHost?
    @State private var renameDraft: String = ""

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if coordinator.orderedHosts.isEmpty {
                    emptyState
                } else {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: 14)], spacing: 14) {
                        ForEach(coordinator.orderedHosts) { runtime in
                            FleetHostCard(
                                runtime: runtime,
                                onOpen: { onSelectHost(runtime.host.hostId) },
                                onTrustNewIdentity: { newId, newName in
                                    coordinator.trustNewIdentity(for: runtime.host.hostId, newHostId: newId, newDisplayName: newName)
                                },
                                onRename: {
                                    renamingHost = runtime.host
                                    renameDraft = runtime.host.label ?? ""
                                },
                                onRemove: {
                                    coordinator.removeHost(hostId: runtime.host.hostId)
                                }
                            )
                        }
                    }
                }
            }
            .padding()
        }
        .navigationTitle("Fleet")
        .toolbar {
            ToolbarItemGroup {
                Button {
                    coordinator.refreshAllNow()
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                Button { onOpenBackup() } label: {
                    Label("Backup", systemImage: "arrow.up.arrow.down")
                }
                Button { onAddHost() } label: {
                    Label("Add machine", systemImage: "plus")
                }
            }
        }
        .alert("Rename Machine", isPresented: Binding(
            get: { renamingHost != nil },
            set: { if !$0 { renamingHost = nil } }
        )) {
            TextField("Local label", text: $renameDraft)
            Button("Save") {
                if let host = renamingHost {
                    coordinator.renameHost(hostId: host.hostId, label: renameDraft)
                }
                renamingHost = nil
            }
            Button("Cancel", role: .cancel) { renamingHost = nil }
        }
    }

    private var emptyState: some View {
        ContentUnavailableView {
            Label("Your Private Fleet", systemImage: "server.rack")
        } description: {
            Text("Connect directly to your Homebase servers and TrueNAS SCALE bridge over Tailscale HTTPS. No cloud or central hub required.")
        } actions: {
            Button("Add or Pair Machine") { onAddHost() }
                .buttonStyle(.borderedProminent)
            Button("Import Registry Backup") { onOpenBackup() }
                .buttonStyle(.bordered)
        }
        .padding(.vertical, 48)
    }
}

private struct FleetHostCard: View {
    let runtime: HostRuntimeState
    let onOpen: () -> Void
    let onTrustNewIdentity: (String, String?) -> Void
    let onRename: () -> Void
    let onRemove: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(HomebaseTheme.levelColor(for: runtime.connection, diskPercent: runtime.summary?.disk?.percent))
                            .frame(width: 9, height: 9)
                        Text(runtime.host.title)
                            .font(.headline)
                    }
                    Text(runtime.host.address)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                Text(runtime.connection.label)
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(HomebaseTheme.levelColor(for: runtime.connection, diskPercent: runtime.summary?.disk?.percent).opacity(0.16), in: Capsule())
                    .foregroundStyle(HomebaseTheme.levelColor(for: runtime.connection, diskPercent: runtime.summary?.disk?.percent))
            }

            if case .identityChanged(let expected, let observed, let newName) = runtime.connection {
                VStack(alignment: .leading, spacing: 6) {
                    Text("A different host answered at this address.")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(HomebaseTheme.warn)
                    Text("Expected \(expected.prefix(8))… · Observed \(observed.prefix(8))…")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                    Button("Trust New Identity & Clear Cache") {
                        onTrustNewIdentity(observed, newName)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            } else if case .unauthorized = runtime.connection {
                Text("Your Tailscale account no longer has a role on this host. Cached telemetry was cleared.")
                    .font(.caption)
                    .foregroundStyle(HomebaseTheme.critical)
            } else if let summary = runtime.summary {
                HStack(spacing: 14) {
                    metricBox(title: "CPU", value: "\(Int(summary.cpu.percent.rounded()))%", percent: summary.cpu.percent)
                    metricBox(title: "Memory", value: "\(Int(summary.memory.percent.rounded()))%", percent: summary.memory.percent)
                    if let disk = summary.disk {
                        metricBox(title: "Storage", value: "\(Int(disk.percent.rounded()))%", percent: disk.percent, warnAt: 85, criticalAt: 95)
                    } else {
                        metricBox(title: "Storage", value: "—", percent: nil)
                    }
                }
                .opacity(runtime.isCachedOnly ? 0.65 : 1.0)

                HStack {
                    if runtime.isCachedOnly, let at = runtime.summaryAt {
                        Label("Cached · \(HomebaseFormat.relative(at))", systemImage: "clock.arrow.circlepath")
                            .font(.caption2)
                            .foregroundStyle(HomebaseTheme.warn)
                    } else {
                        Text("Up \(HomebaseFormat.uptime(summary.uptime))")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if let platform = runtime.identity?.platform {
                        Text(platform)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            } else if case .unreachable(let reason) = runtime.connection {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            } else {
                ProgressView()
                    .controlSize(.small)
            }

            Divider()

            HStack {
                Button("Open Dashboard", action: onOpen)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                Spacer()
                Menu {
                    Button("Rename…", systemImage: "pencil", action: onRename)
                    Button("Remove Machine", systemImage: "trash", role: .destructive, action: onRemove)
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .menuStyle(.borderlessButton)
            }
        }
        .padding(14)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
        )
    }

    private func metricBox(
        title: String,
        value: String,
        percent: Double?,
        warnAt: Double = 85,
        criticalAt: Double = 95
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.caption2)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.title3.monospacedDigit().weight(.semibold))
                .foregroundStyle(percent.map { HomebaseTheme.percentColor($0, warnAt: warnAt, criticalAt: criticalAt) } ?? .primary)
            if let percent {
                ProgressView(value: min(100, max(0, percent)), total: 100)
                    .tint(HomebaseTheme.percentColor(percent, warnAt: warnAt, criticalAt: criticalAt))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
#endif
