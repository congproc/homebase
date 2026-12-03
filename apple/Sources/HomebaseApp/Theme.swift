#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public enum HomebaseTheme {
    /// Homebase brand lime (#d1ee97) and ink (#101113).
    public static let lime = Color(red: 0.820, green: 0.933, blue: 0.592)
    public static let ink = Color(red: 0.063, green: 0.067, blue: 0.075)
    public static let surface = Color(red: 0.102, green: 0.110, blue: 0.125)
    public static let ok = Color.green
    public static let warn = Color.orange
    public static let critical = Color.red

    public static func levelColor(for state: HostConnectionState, diskPercent: Double? = nil) -> Color {
        switch state {
        case .online:
            if let diskPercent {
                if diskPercent >= 95 { return critical }
                if diskPercent >= 85 { return warn }
            }
            return ok
        case .stale, .identityChanged, .incompatible:
            return warn
        case .unreachable, .unauthorized:
            return critical
        case .connecting:
            return .secondary
        }
    }

    public static func percentColor(_ percent: Double, warnAt: Double = 80, criticalAt: Double = 95) -> Color {
        if percent >= criticalAt { return critical }
        if percent >= warnAt { return warn }
        return lime
    }
}

public struct HomebaseLogoMark: View {
    public var statusColor: Color = HomebaseTheme.lime
    public var size: CGFloat = 20

    public init(statusColor: Color = HomebaseTheme.lime, size: CGFloat = 20) {
        self.statusColor = statusColor
        self.size = size
    }

    public var body: some View {
        HStack(spacing: 2) {
            ZStack {
                RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                    .fill(HomebaseTheme.ink)
                    .frame(width: size, height: size)
                Text("h")
                    .font(.system(size: size * 0.72, weight: .bold, design: .rounded))
                    .foregroundStyle(HomebaseTheme.lime)
            }
            Circle()
                .fill(statusColor)
                .frame(width: size * 0.26, height: size * 0.26)
                .offset(y: size * 0.28)
        }
        .accessibilityHidden(true)
    }
}

public enum HomebaseFormat {
    public static func bytes(_ value: Int64) -> String {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .binary
        formatter.allowedUnits = [.useKB, .useMB, .useGB, .useTB]
        return formatter.string(fromByteCount: max(0, value))
    }

    public static func uptime(_ seconds: Double) -> String {
        let total = Int(max(0, seconds))
        let days = total / 86_400
        let hours = (total % 86_400) / 3_600
        let mins = (total % 3_600) / 60
        if days > 0 { return "\(days)d \(hours)h" }
        if hours > 0 { return "\(hours)h \(mins)m" }
        return "\(max(1, mins))m"
    }

    public static func relative(_ date: Date?) -> String {
        guard let date else { return "never" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
#endif
