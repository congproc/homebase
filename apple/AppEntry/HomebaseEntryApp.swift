#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore
import HomebaseApp

@main
struct HomebaseEntryApp: App {
    @State private var coordinator = FleetCoordinator()
    @State private var incomingPairingURL: String?
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            NavigationRootView(
                coordinator: coordinator,
                incomingPairingURL: $incomingPairingURL
            )
            .tint(HomebaseTheme.lime)
            .onAppear {
                coordinator.setAppActive(true)
            }
            .onChange(of: scenePhase) { _, next in
                coordinator.setAppActive(next == .active)
            }
            .onOpenURL { url in
                let raw = url.absoluteString
                if raw.contains("#pair=") || raw.lowercased().hasPrefix("homebase://pair?") {
                    incomingPairingURL = raw
                }
            }
        }
        #if os(macOS)
        .defaultSize(width: 1120, height: 760)
        .commands {
            CommandGroup(after: .newItem) {
                Button("Refresh Fleet") {
                    coordinator.refreshAllNow()
                }
                .keyboardShortcut("r", modifiers: .command)
            }
        }
        #endif
    }
}
#endif
