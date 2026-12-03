#if canImport(SwiftUI)
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif
import HomebaseCore

public struct AddOrPairHostSheet: View {
    @Bindable var coordinator: FleetCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var input: String
    @State private var labelDraft: String = ""
    @State private var verifying = false
    @State private var verified: (address: String, identity: HostIdentity)?
    @State private var errorMessage: String?

    public init(coordinator: FleetCoordinator, initialInput: String = "") {
        self.coordinator = coordinator
        self._input = State(initialValue: initialInput)
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("Tailnet Address or Pairing Link") {
                    HStack {
                        TextField("nas.tail12345.ts.net:8443 or #pair=…", text: $input)
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            .keyboardType(.URL)
                            #endif
                        Button("Paste") {
                            pasteFromClipboard()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    Button {
                        verify()
                    } label: {
                        HStack {
                            Text(verifying ? "Verifying TLS & Identity…" : "Verify Machine")
                            if verifying { Spacer(); ProgressView().controlSize(.small) }
                        }
                    }
                    .disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || verifying)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(HomebaseTheme.critical)
                    }
                }

                if let verified {
                    Section("Verified Host") {
                        LabeledContent("Name", value: verified.identity.displayName)
                        LabeledContent("Address", value: verified.address)
                        LabeledContent("Platform", value: verified.identity.platform)
                        LabeledContent("Host ID", value: "\(verified.identity.hostId.prefix(12))…")
                        TextField("Optional local label", text: $labelDraft)
                    }
                }
            }
            .navigationTitle("Add Machine")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        if let verified {
                            let trimmed = labelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            coordinator.registerVerifiedHost(
                                address: verified.address,
                                identity: verified.identity,
                                label: trimmed.isEmpty ? nil : trimmed
                            )
                            dismiss()
                        }
                    }
                    .disabled(verified == nil)
                }
            }
        }
    }

    private func pasteFromClipboard() {
        #if os(iOS)
        if let str = UIPasteboard.general.string {
            input = str.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        #elseif os(macOS)
        if let str = NSPasteboard.general.string(forType: .string) {
            input = str.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        #endif
    }

    private func verify() {
        verifying = true
        errorMessage = nil
        verified = nil
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            defer { verifying = false }
            do {
                if raw.contains("#pair=") || raw.hasPrefix("pair=") || raw.hasPrefix("{") || raw.lowercased().hasPrefix("homebase://pair?") {
                    verified = try await coordinator.verifyPairingInput(raw)
                } else {
                    verified = try await coordinator.verifyHost(addressInput: raw)
                }
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

public struct RegistryBackupSheet: View {
    @Bindable var coordinator: FleetCoordinator
    @Environment(\.dismiss) private var dismiss

    @State private var importDraft: String = ""
    @State private var statusText: String?

    public var body: some View {
        NavigationStack {
            Form {
                Section("Export Secret-Free Registry") {
                    Text("Exports only registered host addresses, pinned host IDs, and local labels — never passwords, API keys, or cached telemetry.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if let exported = try? coordinator.exportRegistryJSON() {
                        ShareLink("Share Registry JSON", item: exported)
                    }
                }

                Section("Import Registry JSON") {
                    TextEditor(text: $importDraft)
                        .font(.caption.monospaced())
                        .frame(minHeight: 120)
                    Button("Import & Verify Pinning") {
                        do {
                            let plan = try coordinator.importRegistryJSON(importDraft)
                            statusText = "Imported \(plan.added.count) added, \(plan.endpointChanges.count) updated, \(plan.conflicts.count) conflicts refused."
                        } catch {
                            statusText = error.localizedDescription
                        }
                    }
                    .disabled(importDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if let statusText {
                    Section("Result") {
                        Text(statusText).font(.caption)
                    }
                }
            }
            .navigationTitle("Registry Backup")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

public struct OfflineCacheSettingsView: View {
    @Bindable var coordinator: FleetCoordinator
    @State private var retention: OfflineRetentionSettings

    public init(coordinator: FleetCoordinator) {
        self.coordinator = coordinator
        self._retention = State(initialValue: coordinator.cache.retention())
    }

    public var body: some View {
        Form {
            Section("Managed Cache Usage") {
                let stats = coordinator.cacheStats
                LabeledContent("Total Used", value: "\(HomebaseFormat.bytes(Int64(stats.totalBytes))) / \(HomebaseFormat.bytes(Int64(stats.budgetBytes)))")
                LabeledContent("Snapshots", value: HomebaseFormat.bytes(Int64(stats.snapshotBytes)))
                LabeledContent("History Rollups", value: "\(HomebaseFormat.bytes(Int64(stats.rollupBytes))) (\(stats.rollupCount) buckets)")
                ProgressView(value: Double(stats.totalBytes), total: Double(max(1, stats.budgetBytes)))
                    .tint(HomebaseTheme.lime)
            }

            Section("Budget & Retention") {
                Picker("Cache Budget", selection: $retention.budgetBytes) {
                    Text("5 MB").tag(5 * 1024 * 1024)
                    Text("10 MB").tag(10 * 1024 * 1024)
                    Text("25 MB (Recommended)").tag(25 * 1024 * 1024)
                }
                Picker("Snapshot Expiry", selection: $retention.snapshotTtlHours) {
                    Text("6 hours").tag(6)
                    Text("24 hours").tag(24)
                    Text("72 hours").tag(72)
                }
                Button("Save Retention Settings") {
                    coordinator.updateRetention(retention)
                }
            }

            Section("Maintenance") {
                Button("Clear History Only") {
                    coordinator.clearOfflineHistory()
                }
                Button("Clear All Cached Telemetry", role: .destructive) {
                    coordinator.clearAllOfflineCache()
                }
            }
        }
        .navigationTitle("Offline Cache")
    }
}
#endif
