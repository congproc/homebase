#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public enum RootSelection: Hashable {
    case fleet
    case host(String)
    case offlineCache
}

public struct NavigationRootView: View {
    @Bindable var coordinator: FleetCoordinator
    @Binding var incomingPairingURL: String?

    @State private var selection: RootSelection? = .fleet
    @State private var compactPath: [String] = []
    @State private var showingAddSheet = false
    @State private var showingBackupSheet = false
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif

    public init(coordinator: FleetCoordinator, incomingPairingURL: Binding<String?>) {
        self.coordinator = coordinator
        self._incomingPairingURL = incomingPairingURL
    }

    public var body: some View {
        Group {
            #if os(iOS)
            if sizeClass == .compact {
                compactTabLayout
            } else {
                splitLayout
            }
            #else
            splitLayout
            #endif
        }
        .sheet(isPresented: $showingAddSheet) {
            AddOrPairHostSheet(coordinator: coordinator, initialInput: incomingPairingURL ?? "")
                .onDisappear { incomingPairingURL = nil }
        }
        .sheet(isPresented: $showingBackupSheet) {
            RegistryBackupSheet(coordinator: coordinator)
        }
        .onChange(of: incomingPairingURL) { _, newValue in
            if newValue != nil { showingAddSheet = true }
        }
    }

    private var splitLayout: some View {
        NavigationSplitView {
            List(selection: $selection) {
                Section("Fleet") {
                    Label("Overview", systemImage: "square.grid.2x2")
                        .tag(RootSelection.fleet)
                }

                Section("Machines") {
                    if coordinator.orderedHosts.isEmpty {
                        Text("No machines added yet")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(coordinator.orderedHosts) { runtime in
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(HomebaseTheme.levelColor(for: runtime.connection, diskPercent: runtime.summary?.disk?.percent))
                                    .frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(runtime.host.title)
                                        .fontWeight(.medium)
                                    Text(runtime.connection.label)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .tag(RootSelection.host(runtime.host.hostId))
                        }
                    }
                }

                Section("Storage & Sync") {
                    Label("Offline Cache", systemImage: "internaldrive")
                        .tag(RootSelection.offlineCache)
                }
            }
            .navigationTitle("homebase.")
            .toolbar {
                ToolbarItem {
                    Button { showingAddSheet = true } label: {
                        Label("Add machine", systemImage: "plus")
                    }
                }
                ToolbarItem {
                    Button { showingBackupSheet = true } label: {
                        Label("Backup", systemImage: "arrow.up.arrow.down")
                    }
                }
            }
        } detail: {
            switch selection ?? .fleet {
            case .fleet:
                FleetOverviewView(
                    coordinator: coordinator,
                    onSelectHost: { hostId in
                        coordinator.selectHost(hostId)
                        selection = .host(hostId)
                    },
                    onAddHost: { showingAddSheet = true },
                    onOpenBackup: { showingBackupSheet = true }
                )
            case .host(let hostId):
                HostDetailView(coordinator: coordinator, hostId: hostId)
            case .offlineCache:
                OfflineCacheSettingsView(coordinator: coordinator)
            }
        }
        .onChange(of: selection) { _, next in
            if case .host(let id) = next {
                coordinator.selectHost(id)
            }
        }
    }

    #if os(iOS)
    private var compactTabLayout: some View {
        TabView {
            NavigationStack(path: $compactPath) {
                FleetOverviewView(
                    coordinator: coordinator,
                    onSelectHost: { hostId in
                        coordinator.selectHost(hostId)
                        compactPath.append(hostId)
                    },
                    onAddHost: { showingAddSheet = true },
                    onOpenBackup: { showingBackupSheet = true }
                )
                .navigationDestination(for: String.self) { hostId in
                    HostDetailView(coordinator: coordinator, hostId: hostId)
                }
            }
            .tabItem {
                Label("Fleet", systemImage: "square.grid.2x2")
            }

            NavigationStack {
                if let hostId = coordinator.selectedHostId {
                    HostDetailView(coordinator: coordinator, hostId: hostId)
                } else {
                    ContentUnavailableView(
                        "No Host Selected",
                        systemImage: "server.rack",
                        description: Text("Add a Homebase machine or TrueNAS bridge from the Fleet tab.")
                    )
                }
            }
            .tabItem {
                Label("Machine", systemImage: "server.rack")
            }

            NavigationStack {
                OfflineCacheSettingsView(coordinator: coordinator)
            }
            .tabItem {
                Label("Offline", systemImage: "internaldrive")
            }
        }
    }
    #endif
}
#endif
