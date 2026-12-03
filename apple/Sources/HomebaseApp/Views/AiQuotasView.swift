#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public struct AiQuotasSectionView: View {
    public let runtime: HostRuntimeState

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let limits = runtime.aiLimits, !limits.agents.isEmpty {
                ForEach(limits.agents) { agent in
                    GroupBox {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text(agentTitle(agent.agent))
                                    .font(.headline)
                                if let plan = agent.plan, !plan.isEmpty {
                                    Text(plan)
                                        .font(.caption)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Color.secondary.opacity(0.15), in: Capsule())
                                }
                                Spacer()
                                Text(agent.available ? (agent.stale ? "Stale" : agent.source) : "Unavailable")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(agent.available ? (agent.stale ? HomebaseTheme.warn : HomebaseTheme.ok) : .secondary)
                            }

                            if !agent.available {
                                Text(agent.note ?? "Quota reading unavailable (missing readings are never shown as zero).")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            } else {
                                ForEach(agent.windows) { window in
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack {
                                            Text(window.group.map { "\($0) · \(window.label)" } ?? window.label)
                                                .font(.subheadline)
                                            Spacer()
                                            Text("\(Int(window.usedPercent.rounded()))%")
                                                .font(.subheadline.monospacedDigit().weight(.semibold))
                                                .foregroundStyle(HomebaseTheme.percentColor(window.usedPercent))
                                        }
                                        ProgressView(value: min(100, max(0, window.usedPercent)), total: 100)
                                            .tint(HomebaseTheme.percentColor(window.usedPercent))
                                        if let resetsAt = window.resetsAt {
                                            Text("Resets \(HomebaseFormat.relative(Date(timeIntervalSince1970: Double(resetsAt) / 1000)))")
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                }

                                if let credits = agent.resetCredits, credits.availableCount > 0 {
                                    Label("\(credits.availableCount) banked reset credit\(credits.availableCount == 1 ? "" : "s") available", systemImage: "gift")
                                        .font(.caption)
                                        .foregroundStyle(HomebaseTheme.lime)
                                }
                            }
                        }
                    }
                }
            } else {
                ContentUnavailableView(
                    "No AI Quotas Reported",
                    systemImage: "sparkles",
                    description: Text("AI subscription quotas appear when Claude Code, Codex, or Antigravity is detected on this host.")
                )
            }

            if let models = runtime.status?.models, !models.isEmpty {
                GroupBox("Loaded Local Models (Ollama)") {
                    ForEach(models) { model in
                        LabeledContent(model.name, value: model.size.map(HomebaseFormat.bytes) ?? "loaded")
                    }
                }
            }
        }
    }

    private func agentTitle(_ id: String) -> String {
        switch id.lowercased() {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "antigravity": return "Antigravity"
        default: return id.capitalized
        }
    }
}
#endif
