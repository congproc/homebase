#if canImport(SwiftUI)
import SwiftUI
import HomebaseCore

public struct ServicesSectionView: View {
    @Bindable var coordinator: FleetCoordinator
    public let runtime: HostRuntimeState
    public let onFeedback: (String) -> Void

    @State private var busyKey: String?
    @State private var pendingAction: (kind: String, id: String, action: String, label: String)?

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let services = runtime.power?.services, !services.isEmpty {
                GroupBox("Hosted Services") {
                    VStack(spacing: 10) {
                        ForEach(services) { svc in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(svc.name)
                                        .font(.subheadline.weight(.semibold))
                                    Text(svc.description)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text(svc.state == "active" ? "Running" : svc.state.capitalized)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(svc.state == "active" ? HomebaseTheme.ok : .secondary)

                                if runtime.canMutate && svc.manual != true {
                                    Button("Restart") {
                                        pendingAction = (kind: "service", id: svc.id, action: "restart", label: svc.name)
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(busyKey != nil)
                                }
                            }
                            if svc.id != services.last?.id { Divider() }
                        }
                    }
                }
            }

            if let containers = runtime.status?.containers.items, !containers.isEmpty {
                GroupBox("Containers & Apps") {
                    VStack(spacing: 10) {
                        ForEach(containers) { item in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.Names)
                                        .font(.subheadline.weight(.semibold))
                                    Text(item.Image)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                Text(item.State.capitalized)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(item.State == "running" ? HomebaseTheme.ok : .secondary)

                                if runtime.canMutate {
                                    let nextAction = item.State == "running" ? "stop" : "start"
                                    Button(nextAction.capitalized) {
                                        if nextAction == "stop" {
                                            pendingAction = (kind: "docker", id: item.ID, action: "stop", label: item.Names)
                                        } else {
                                            run(kind: "docker", id: item.ID, action: "start")
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(busyKey != nil)
                                }
                            }
                            if item.id != containers.last?.id { Divider() }
                        }
                    }
                }
            }
        }
        .confirmationDialog(
            pendingAction.map { "\($0.action.capitalized) \($0.label)?" } ?? "",
            isPresented: Binding(
                get: { pendingAction != nil },
                set: { if !$0 { pendingAction = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let pending = pendingAction {
                Button("\(pending.action.capitalized) \(pending.label)", role: pending.action == "stop" ? .destructive : nil) {
                    run(kind: pending.kind, id: pending.id, action: pending.action)
                    pendingAction = nil
                }
            }
            Button("Cancel", role: .cancel) { pendingAction = nil }
        } message: {
            if let pending = pendingAction {
                Text(pending.action == "stop"
                    ? "Active connections to \(pending.label) will be interrupted until you start it again."
                    : "\(pending.label) will restart briefly.")
            }
        }
    }

    private func run(kind: String, id: String, action: String) {
        let key = "\(kind):\(id):\(action)"
        busyKey = key
        Task {
            defer { busyKey = nil }
            do {
                let message = try await coordinator.runHostAction(hostId: runtime.host.hostId, kind: kind, id: id, action: action)
                onFeedback(message)
            } catch {
                onFeedback(error.localizedDescription)
            }
        }
    }
}

public struct PowerAndControlsSectionView: View {
    @Bindable var coordinator: FleetCoordinator
    public let runtime: HostRuntimeState
    public let onFeedback: (String) -> Void

    @State private var pendingPowerAction: String?
    @State private var passwordInput: String = ""
    @State private var submitting = false

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let energy = runtime.status?.energy, energy.configured {
                GroupBox("Electricity Usage") {
                    if energy.available == true {
                        if let watts = energy.watts {
                            LabeledContent("Live Power", value: String(format: "%.1f W", watts))
                        }
                        if let today = energy.today {
                            LabeledContent("Today", value: String(format: "%.0f Wh", today))
                        }
                        if let month = energy.month {
                            LabeledContent("This Month", value: String(format: "%.2f kWh", month / 1000))
                        }
                    } else {
                        Text(energy.error ?? "Smart plug reading unavailable.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if let power = runtime.power, power.installed {
                GroupBox("Nightly Sleep Policy") {
                    LabeledContent("Schedule", value: power.config.enabled ? "\(power.config.sleepTime) – \(power.config.wakeTime) (\(power.timezone))" : "Disabled")
                    LabeledContent("Last Outcome", value: power.lastOutcome)
                }
            }

            GroupBox("Privileged Machine Controls") {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Restart and power-off require an active online connection, owner role, and server login password verification.")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    HStack(spacing: 12) {
                        Button("Restart Host", systemImage: "arrow.triangle.2.circlepath") {
                            passwordInput = ""
                            pendingPowerAction = "reboot"
                        }
                        .buttonStyle(.bordered)
                        .disabled(!runtime.canMutate || runtime.machine?.reboot == false)

                        Button("Power Off", systemImage: "power", role: .destructive) {
                            passwordInput = ""
                            pendingPowerAction = "poweroff"
                        }
                        .buttonStyle(.bordered)
                        .disabled(!runtime.canMutate || runtime.machine?.poweroff == false)
                    }

                    if !runtime.canMutate {
                        Label("Unavailable while offline — mutations are never queued.", systemImage: "lock.fill")
                            .font(.caption2)
                            .foregroundStyle(HomebaseTheme.warn)
                    }
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { pendingPowerAction != nil },
            set: { if !$0 { pendingPowerAction = nil; passwordInput = "" } }
        )) {
            NavigationStack {
                Form {
                    Section {
                        Text("Enter the server account password for \(runtime.host.title). It is checked once by the host and never stored.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        SecureField("Server password", text: $passwordInput)
                    }
                }
                .navigationTitle(pendingPowerAction == "reboot" ? "Confirm Restart" : "Confirm Power Off")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            pendingPowerAction = nil
                            passwordInput = ""
                        }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(pendingPowerAction == "reboot" ? "Restart" : "Power Off") {
                            guard let action = pendingPowerAction else { return }
                            let pwd = passwordInput
                            passwordInput = ""
                            submitting = true
                            Task {
                                defer {
                                    submitting = false
                                    pendingPowerAction = nil
                                }
                                do {
                                    let out = try await coordinator.runMachinePowerAction(hostId: runtime.host.hostId, action: action, password: pwd)
                                    onFeedback(out)
                                } catch {
                                    onFeedback(error.localizedDescription)
                                }
                            }
                        }
                        .disabled(passwordInput.isEmpty || submitting)
                    }
                }
            }
        }
    }
}
#endif
