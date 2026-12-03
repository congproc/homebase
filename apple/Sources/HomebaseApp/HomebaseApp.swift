#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

/// Root scene view shared across iOS, iPadOS, and macOS app entrypoints.
public struct HomebaseRootSceneView: View {
    @State private var coordinator = FleetCoordinator()
    @State private var incomingPairingURL: String?
    @Environment(\.scenePhase) private var scenePhase

    public init() {}

    public var body: some View {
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
            if url.absoluteString.contains("#pair=") {
                incomingPairingURL = url.absoluteString
            }
        }
    }
}
#endif
