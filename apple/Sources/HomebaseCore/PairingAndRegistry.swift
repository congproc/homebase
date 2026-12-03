import Foundation

public struct PairingPayload: Equatable, Sendable {
    public let protocolVersion: Int
    public let address: String
    public let endpoint: String
    public let hostId: String
    public let displayName: String
}

public struct RegistryExportDocument: Codable, Equatable, Sendable {
    public let format: String
    public let version: Int
    public let exportedAt: String
    public let preferredOrigin: String?
    public let machines: [RegisteredHost]

    public static let formatName = "homebase.fleet.registry"
    public static let currentVersion = 1
}

public struct RegistryImportConflict: Equatable, Sendable {
    public let address: String
    public let existingHostId: String
    public let importedHostId: String
    public let displayName: String
}

public struct RegistryEndpointChange: Equatable, Sendable {
    public let fromAddress: String
    public let toAddress: String
    public let host: RegisteredHost
}

public struct RegistryImportPlan: Equatable, Sendable {
    public let preferredOrigin: String?
    public let added: [RegisteredHost]
    public let endpointChanges: [RegistryEndpointChange]
    public let unchanged: [RegisteredHost]
    public let conflicts: [RegistryImportConflict]
    public let invalidCount: Int
}

public enum RegistryValidationError: Error, LocalizedError, Equatable, Sendable {
    case invalidAddress(String)
    case invalidPairingPayload(String)
    case invalidExport(String)

    public var errorDescription: String? {
        switch self {
        case .invalidAddress(let msg),
             .invalidPairingPayload(let msg),
             .invalidExport(let msg):
            return msg
        }
    }
}

public enum FleetAddressValidator {
    private static let labelRegex = try! NSRegularExpression(pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
    private static let ipv4Regex = try! NSRegularExpression(pattern: "^\\d{1,3}(?:\\.\\d{1,3}){3}$")

    public static func isHostId(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 128
    }

    public static func isDisplayName(_ value: String) -> Bool {
        value.count <= 64
    }

    public static func normalizeAddress(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            return nil
        }

        let candidate = trimmed.lowercased().hasPrefix("https://") ? trimmed : "https://\(trimmed)"
        guard let components = URLComponents(string: candidate),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              let rawHost = components.host, !rawHost.isEmpty
        else {
            return nil
        }

        if components.path == "/" && !trimmed.lowercased().hasPrefix("https://") {
            return nil
        }

        let host = rawHost.lowercased().hasSuffix(".") ? String(rawHost.lowercased().dropLast()) : rawHost.lowercased()
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard !labels.isEmpty else { return nil }
        for label in labels {
            let s = String(label)
            let range = NSRange(s.startIndex..<s.endIndex, in: s)
            guard labelRegex.firstMatch(in: s, range: range) != nil else { return nil }
        }

        if let port = components.port {
            guard (1...65535).contains(port) else { return nil }
            return port == 443 ? host : "\(host):\(port)"
        }
        return host
    }

    public static func tailnetSuffix(of hostname: String) -> String? {
        let host = hostname.lowercased().hasSuffix(".") ? String(hostname.lowercased().dropLast()) : hostname.lowercased()
        let labels = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard labels.count >= 4, labels[labels.count - 2] == "ts", labels[labels.count - 1] == "net" else {
            return nil
        }
        for label in labels {
            let range = NSRange(label.startIndex..<label.endIndex, in: label)
            guard labelRegex.firstMatch(in: label, range: range) != nil else { return nil }
        }
        return labels.dropFirst().joined(separator: ".")
    }

    /// Requires a Tailscale MagicDNS `.ts.net` hostname (or expands a short name when `defaultTailnet` is known).
    public static func validateTailnetAddress(
        _ input: String,
        defaultTailnet: String? = nil,
        defaultPort: Int? = 8443
    ) throws -> String {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        // Count colons after the scheme: "https://host:8443" has two colons but is not IPv6.
        let afterScheme = trimmed.lowercased().hasPrefix("https://") ? String(trimmed.dropFirst("https://".count)) : trimmed
        if afterScheme.filter({ $0 == ":" }).count >= 2 {
            throw RegistryValidationError.invalidAddress("Enter a Tailscale MagicDNS name (e.g. nas.tail1234.ts.net:8443), not an IP address.")
        }
        guard let normalized = normalizeAddress(trimmed) else {
            throw RegistryValidationError.invalidAddress("Enter an HTTPS MagicDNS address (e.g. nas.tail1234.ts.net:8443) with no path or http://.")
        }

        let hostPort = normalized.split(separator: ":", maxSplits: 1).map(String.init)
        let host = hostPort[0]
        let explicitPort = hostPort.count == 2 ? hostPort[1] : nil

        let ipRange = NSRange(host.startIndex..<host.endIndex, in: host)
        if ipv4Regex.firstMatch(in: host, range: ipRange) != nil {
            throw RegistryValidationError.invalidAddress("Enter a Tailscale MagicDNS name, not an IPv4 address.")
        }

        if let defaultTailnet, !host.contains(".") {
            if let explicitPort {
                return "\(host).\(defaultTailnet):\(explicitPort)"
            }
            if let defaultPort, defaultPort != 443 {
                return "\(host).\(defaultTailnet):\(defaultPort)"
            }
            return "\(host).\(defaultTailnet)"
        }

        guard tailnetSuffix(of: host) != nil else {
            throw RegistryValidationError.invalidAddress("Address must end with a Tailscale MagicDNS suffix (.ts.net).")
        }
        return normalized
    }

    public static func parseExactHttpsOrigin(_ value: String?) -> String? {
        guard let value, !value.isEmpty, !value.contains("*"),
              value.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              let url = URL(string: value),
              url.scheme == "https",
              url.user == nil,
              url.password == nil,
              url.path.isEmpty,
              url.query == nil,
              url.fragment == nil,
              let host = url.host, !host.isEmpty
        else {
            return nil
        }
        let port = url.port
        let reconstructed = port.map { "https://\(host):\($0)" } ?? "https://\(host)"
        return reconstructed == value ? value : nil
    }
}

public enum PairingParser {
    private struct RawPairingJSON: Decodable {
        let `protocol`: Int?
        let v: Int?
        let endpoint: String?
        let hostId: String?
        let displayName: String?
        let name: String?
    }

    /// Parses secret-free pairing payloads emitted by `homebase pair` or `truenas-bridge --pair`
    /// (full URL with `#pair=...`, fragment string, or JSON payload).
    public static func parse(_ raw: String) throws -> PairingPayload {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw RegistryValidationError.invalidPairingPayload("Pairing input is empty.")
        }

        let version: Int?
        let endpoint: String?
        let hostId: String?
        let displayName: String?

        if trimmed.hasPrefix("{") {
            guard let data = trimmed.data(using: .utf8),
                  let parsed = try? JSONDecoder().decode(RawPairingJSON.self, from: data)
            else {
                throw RegistryValidationError.invalidPairingPayload("Invalid pairing JSON.")
            }
            version = parsed.protocol ?? parsed.v
            endpoint = parsed.endpoint
            hostId = parsed.hostId
            displayName = parsed.displayName ?? parsed.name
        } else {
            let query: String
            if trimmed.hasPrefix("#pair=") {
                query = String(trimmed.dropFirst("#pair=".count))
            } else if trimmed.hasPrefix("pair=") {
                query = String(trimmed.dropFirst("pair=".count))
            } else if trimmed.lowercased().hasPrefix("homebase://pair?"),
                      let url = URL(string: trimmed),
                      let rawQuery = url.query {
                query = rawQuery
            } else if let range = trimmed.range(of: "#pair=") {
                guard let url = URL(string: trimmed), url.scheme == "https" else {
                    throw RegistryValidationError.invalidPairingPayload("Pairing link must use https://.")
                }
                query = String(trimmed[range.upperBound...])
            } else {
                throw RegistryValidationError.invalidPairingPayload("Not a Homebase pairing link or payload.")
            }

            var components = URLComponents()
            components.percentEncodedQuery = query
            let items = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            version = items["v"].flatMap(Int.init)
            endpoint = items["endpoint"]
            hostId = items["hostId"]
            displayName = items["name"]
        }

        guard version == 1 else {
            throw RegistryValidationError.invalidPairingPayload("Unsupported pairing protocol version.")
        }
        guard let validOrigin = FleetAddressValidator.parseExactHttpsOrigin(endpoint),
              let address = FleetAddressValidator.normalizeAddress(validOrigin)
        else {
            throw RegistryValidationError.invalidPairingPayload("Pairing payload has an invalid HTTPS endpoint.")
        }
        guard let hostId, FleetAddressValidator.isHostId(hostId) else {
            throw RegistryValidationError.invalidPairingPayload("Pairing payload is missing a valid host ID.")
        }
        let cleanName = (displayName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty, FleetAddressValidator.isDisplayName(cleanName) else {
            throw RegistryValidationError.invalidPairingPayload("Pairing payload has an invalid display name.")
        }

        return PairingPayload(
            protocolVersion: 1,
            address: address,
            endpoint: validOrigin,
            hostId: hostId,
            displayName: cleanName
        )
    }
}

public enum RegistryTransfer {
    public static func exportJSON(
        hosts: [RegisteredHost],
        preferredOrigin: String? = nil,
        exportedAt: Date = Date()
    ) throws -> String {
        let formatter = ISO8601DateFormatter()
        let doc = RegistryExportDocument(
            format: RegistryExportDocument.formatName,
            version: RegistryExportDocument.currentVersion,
            exportedAt: formatter.string(from: exportedAt),
            preferredOrigin: FleetAddressValidator.parseExactHttpsOrigin(preferredOrigin),
            machines: hosts.map {
                RegisteredHost(
                    address: $0.address,
                    hostId: $0.hostId,
                    displayName: $0.displayName,
                    label: $0.label,
                    addedAt: $0.addedAt
                )
            }
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(doc)
        guard let json = String(data: data, encoding: .utf8) else {
            throw RegistryValidationError.invalidExport("Unable to encode registry JSON.")
        }
        return json
    }

    public static func planImport(
        rawJSON: String,
        currentHosts: [RegisteredHost]
    ) throws -> RegistryImportPlan {
        guard let data = rawJSON.data(using: .utf8),
              let doc = try? JSONDecoder().decode(RegistryExportDocument.self, from: data)
        else {
            throw RegistryValidationError.invalidExport("Invalid Homebase fleet registry JSON.")
        }
        guard doc.format == RegistryExportDocument.formatName else {
            throw RegistryValidationError.invalidExport("Not a Homebase fleet registry export.")
        }
        guard doc.version == RegistryExportDocument.currentVersion else {
            throw RegistryValidationError.invalidExport("Unsupported registry export version (\(doc.version)).")
        }

        let byAddress = Dictionary(uniqueKeysWithValues: currentHosts.map { ($0.address, $0) })
        let byHostId = Dictionary(uniqueKeysWithValues: currentHosts.map { ($0.hostId, $0) })

        var added: [RegisteredHost] = []
        var endpointChanges: [RegistryEndpointChange] = []
        var unchanged: [RegisteredHost] = []
        var conflicts: [RegistryImportConflict] = []
        var invalidCount = 0

        var seenAddresses: Set<String> = []
        var seenHostIds: Set<String> = []

        for entry in doc.machines {
            guard let normalized = try? FleetAddressValidator.validateTailnetAddress(entry.address),
                  FleetAddressValidator.isHostId(entry.hostId),
                  FleetAddressValidator.isDisplayName(entry.displayName),
                  entry.label.map({ $0.count <= 64 }) ?? true
            else {
                invalidCount += 1
                continue
            }

            if seenAddresses.contains(normalized) || seenHostIds.contains(entry.hostId) {
                continue
            }
            seenAddresses.insert(normalized)
            seenHostIds.insert(entry.hostId)

            let clean = RegisteredHost(
                address: normalized,
                hostId: entry.hostId,
                displayName: entry.displayName,
                label: entry.label,
                addedAt: entry.addedAt
            )

            if let existing = byAddress[normalized] {
                if existing.hostId == clean.hostId {
                    unchanged.append(clean)
                } else {
                    // Never silently overwrite a pinned hostId at an existing address.
                    conflicts.append(RegistryImportConflict(
                        address: normalized,
                        existingHostId: existing.hostId,
                        importedHostId: clean.hostId,
                        displayName: clean.displayName
                    ))
                }
                continue
            }

            if let existingHost = byHostId[clean.hostId] {
                endpointChanges.append(RegistryEndpointChange(
                    fromAddress: existingHost.address,
                    toAddress: normalized,
                    host: clean
                ))
                continue
            }

            added.append(clean)
        }

        return RegistryImportPlan(
            preferredOrigin: FleetAddressValidator.parseExactHttpsOrigin(doc.preferredOrigin),
            added: added,
            endpointChanges: endpointChanges,
            unchanged: unchanged,
            conflicts: conflicts,
            invalidCount: invalidCount
        )
    }

    public static func applyImport(
        currentHosts: [RegisteredHost],
        plan: RegistryImportPlan,
        includeEndpointChanges: Bool = true
    ) -> [RegisteredHost] {
        var next = currentHosts
        if includeEndpointChanges {
            for change in plan.endpointChanges {
                if let idx = next.firstIndex(where: { $0.hostId == change.host.hostId }),
                   !next.contains(where: { $0.address == change.toAddress && $0.hostId != change.host.hostId }) {
                    next[idx].address = change.toAddress
                    next[idx].displayName = change.host.displayName
                }
            }
        }
        for host in plan.added {
            if !next.contains(where: { $0.address == host.address || $0.hostId == host.hostId }) {
                next.append(host)
            }
        }
        return next
    }
}
