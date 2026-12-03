#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public struct StorageSectionView: View {
    public let runtime: HostRuntimeState

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let pools = runtime.status?.truenas?.pools, !pools.isEmpty {
                GroupBox("ZFS Storage Pools") {
                    VStack(spacing: 12) {
                        ForEach(pools) { pool in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(pool.name)
                                        .font(.headline)
                                    Text(pool.status)
                                        .font(.caption2.weight(.semibold))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background((pool.healthy ? HomebaseTheme.ok : HomebaseTheme.critical).opacity(0.16), in: Capsule())
                                        .foregroundStyle(pool.healthy ? HomebaseTheme.ok : HomebaseTheme.critical)
                                    Spacer()
                                    Text("\(Int(pool.percent.rounded()))%")
                                        .font(.subheadline.monospacedDigit().weight(.semibold))
                                        .foregroundStyle(HomebaseTheme.percentColor(pool.percent, warnAt: 85, criticalAt: 95))
                                }
                                ProgressView(value: min(100, max(0, pool.percent)), total: 100)
                                    .tint(HomebaseTheme.percentColor(pool.percent, warnAt: 85, criticalAt: 95))
                                Text("\(HomebaseFormat.bytes(pool.used)) used · \(HomebaseFormat.bytes(pool.free)) free of \(HomebaseFormat.bytes(pool.total))")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }

            if let disks = runtime.status?.disks?.items, !disks.isEmpty {
                GroupBox("Physical Drives") {
                    VStack(spacing: 12) {
                        ForEach(disks) { disk in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(disk.model ?? disk.name)
                                            .font(.subheadline.weight(.semibold))
                                        Text("\(disk.kind) · \(HomebaseFormat.bytes(disk.size))\(disk.system ? " · system" : "")")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if let temp = disk.temperature {
                                        Label("\(Int(temp.rounded()))°C", systemImage: "thermometer.medium")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(temp >= 55 ? HomebaseTheme.warn : .secondary)
                                    }
                                    smartBadge(disk.smart)
                                }

                                if let usage = disk.usage, usage.total > 0 {
                                    let pct = (Double(usage.used) / Double(usage.total)) * 100
                                    ProgressView(value: min(100, max(0, pct)), total: 100)
                                        .tint(HomebaseTheme.percentColor(pct, warnAt: 85, criticalAt: 95))
                                }
                            }
                            if disk.id != disks.last?.id { Divider() }
                        }
                    }
                }
            } else {
                ContentUnavailableView(
                    "No Drive Details",
                    systemImage: "internaldrive",
                    description: Text(runtime.status?.disks?.error ?? "Drive inventory is not available.")
                )
            }
        }
    }

    @ViewBuilder
    private func smartBadge(_ smart: DiskSmartInfo?) -> some View {
        let label: String = {
            guard let smart else { return "—" }
            if smart.state == "standby" { return "Standby" }
            if smart.state != "ok" { return "Unavailable" }
            if smart.level == "critical" { return "Failing" }
            if smart.level == "warn" { return "Check" }
            return "Healthy"
        }()
        let color: Color = {
            guard let smart, smart.state == "ok" else { return .secondary }
            if smart.level == "critical" { return HomebaseTheme.critical }
            if smart.level == "warn" { return HomebaseTheme.warn }
            return HomebaseTheme.ok
        }()
        Text(label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.16), in: Capsule())
            .foregroundStyle(color)
    }
}
#endif
