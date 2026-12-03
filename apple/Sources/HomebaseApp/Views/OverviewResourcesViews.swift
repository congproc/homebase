#if canImport(SwiftUI)
import SwiftUI
#if canImport(Charts)
import Charts
#endif
import HomebaseCore

public struct HostOverviewSectionView: View {
    public let runtime: HostRuntimeState

    public var body: some View {
        if let status = runtime.status {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 12) {
                    statTile(title: "CPU", value: "\(Int(status.cpu.rounded()))%", detail: "\(status.cores) cores", percent: status.cpu)
                    statTile(title: "Memory", value: "\(Int(status.memory.percent.rounded()))%", detail: "\(HomebaseFormat.bytes(status.memory.used)) / \(HomebaseFormat.bytes(status.memory.total))", percent: status.memory.percent)
                    if let disk = status.disk, disk.total > 0 {
                        let pct = disk.resolvedPercent
                        statTile(title: "Storage", value: "\(Int(pct.rounded()))%", detail: "\(HomebaseFormat.bytes(disk.used)) / \(HomebaseFormat.bytes(disk.total))", percent: pct, warnAt: 85, criticalAt: 95)
                    }
                }

                #if canImport(Charts)
                if status.history.count > 1 {
                    ActivitySparkChartView(points: status.history)
                }
                #endif

                GroupBox("Host Details") {
                    LabeledContent("Platform", value: status.platform)
                    LabeledContent("Uptime", value: HomebaseFormat.uptime(status.uptime))
                    if let cpuModel = status.cpuModel, !cpuModel.isEmpty {
                        LabeledContent("Processor", value: cpuModel)
                    }
                    if let iface = status.interfaces.first {
                        LabeledContent("IP Address", value: "\(iface.address) (\(iface.name))")
                    }
                    if let version = status.version {
                        LabeledContent("Homebase Agent", value: "v\(version)")
                    }
                }

                if !status.events.isEmpty {
                    GroupBox("Recent Events") {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(status.events.prefix(10)) { event in
                                HStack(alignment: .top) {
                                    Text(event.message)
                                        .font(.subheadline)
                                    Spacer()
                                    Text(HomebaseFormat.relative(Date(timeIntervalSince1970: Double(event.at) / 1000)))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
        } else if let summary = runtime.summary {
            GroupBox("Summary") {
                LabeledContent("CPU", value: "\(Int(summary.cpu.percent.rounded()))%")
                LabeledContent("Memory", value: "\(Int(summary.memory.percent.rounded()))%")
                if let disk = summary.disk {
                    LabeledContent("Storage", value: "\(Int(disk.percent.rounded()))%")
                }
                LabeledContent("Uptime", value: HomebaseFormat.uptime(summary.uptime))
            }
        } else {
            ContentUnavailableView(
                "No Telemetry Yet",
                systemImage: "waveform.path.ecg",
                description: Text(runtime.connection.label)
            )
        }
    }

    private func statTile(
        title: String,
        value: String,
        detail: String,
        percent: Double,
        warnAt: Double = 80,
        criticalAt: Double = 95
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.title2.monospacedDigit().weight(.bold))
                .foregroundStyle(HomebaseTheme.percentColor(percent, warnAt: warnAt, criticalAt: criticalAt))
            ProgressView(value: min(100, max(0, percent)), total: 100)
                .tint(HomebaseTheme.percentColor(percent, warnAt: warnAt, criticalAt: criticalAt))
            Text(detail)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

public struct HostResourcesSectionView: View {
    public let runtime: HostRuntimeState

    public var body: some View {
        if let status = runtime.status {
            VStack(alignment: .leading, spacing: 16) {
                #if canImport(Charts)
                if status.history.count > 1 {
                    ActivitySparkChartView(points: status.history)
                }
                #endif

                GroupBox("Load Average") {
                    let formatted = status.load.map { String(format: "%.2f", $0) }.joined(separator: "  ·  ")
                    LabeledContent("1m / 5m / 15m", value: formatted.isEmpty ? "—" : formatted)
                    LabeledContent("Memory Used", value: "\(HomebaseFormat.bytes(status.memory.used)) of \(HomebaseFormat.bytes(status.memory.total))")
                    LabeledContent("Recent Samples", value: "\(status.history.count) points")
                }

                GroupBox("Top Processes") {
                    if status.processes.isEmpty {
                        Text("No per-process data reported by this host.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        VStack(spacing: 8) {
                            ForEach(status.processes.prefix(12)) { proc in
                                HStack {
                                    Text(proc.name)
                                        .font(.subheadline.monospaced())
                                        .lineLimit(1)
                                    Spacer()
                                    Text(String(format: "CPU %.1f%%", proc.cpu))
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                    Text(String(format: "Mem %.1f%%", proc.memory))
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
        } else {
            ContentUnavailableView("Resources Unavailable", systemImage: "cpu")
        }
    }
}

#if canImport(Charts)
private struct ActivitySparkChartView: View {
    let points: [MetricPoint]

    var body: some View {
        GroupBox("Live Activity (CPU & Memory)") {
            Chart {
                ForEach(points) { pt in
                    let date = Date(timeIntervalSince1970: Double(pt.at) / 1000)
                    LineMark(
                        x: .value("Time", date),
                        y: .value("CPU %", pt.cpu),
                        series: .value("Metric", "CPU")
                    )
                    .foregroundStyle(HomebaseTheme.lime)
                    .interpolationMethod(.catmullRom)

                    LineMark(
                        x: .value("Time", date),
                        y: .value("Memory %", pt.memory),
                        series: .value("Metric", "Memory")
                    )
                    .foregroundStyle(Color.cyan)
                    .interpolationMethod(.catmullRom)
                }
            }
            .chartYScale(domain: 0...100)
            .chartYAxis {
                AxisMarks(values: [0, 50, 100]) { value in
                    AxisGridLine()
                    AxisValueLabel {
                        if let v = value.as(Int.self) { Text("\(v)%").font(.caption2) }
                    }
                }
            }
            .frame(height: 150)

            HStack(spacing: 14) {
                Label("CPU", systemImage: "circle.fill")
                    .font(.caption2)
                    .foregroundStyle(HomebaseTheme.lime)
                Label("Memory", systemImage: "circle.fill")
                    .font(.caption2)
                    .foregroundStyle(Color.cyan)
                Spacer()
                Text("\(points.count) samples")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(.top, 4)
        }
    }
}
#endif
#endif
