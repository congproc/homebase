import Foundation

public enum HostAPIError: Error, LocalizedError, Equatable, Sendable {
    case invalidEndpoint
    case unreachable(String)
    case unauthorized
    case wrongHost(expected: String, actual: String?)
    case incompatible(statusCode: Int?)
    case serverError(String)

    public var errorDescription: String? {
        switch self {
        case .invalidEndpoint:
            return "Invalid HTTPS endpoint."
        case .unreachable(let detail):
            return detail.isEmpty ? "Host is unreachable." : detail
        case .unauthorized:
            return "Access denied by host (403)."
        case .wrongHost:
            return "Host identity mismatch — mutation refused."
        case .incompatible(let code):
            return code.map { "Incompatible response (HTTP \($0))." } ?? "Incompatible response from host."
        case .serverError(let message):
            return message
        }
    }
}

public struct ActionResult: Codable, Equatable, Sendable {
    public let output: String?
}

/// Strict-TLS URLSession client speaking the Homebase /api/v1/* contract.
/// Never bypasses TLS certificate validation and binds all mutations to X-Server-Token and X-Homebase-Host.
public final class HostAPIClient: Sendable {
    private let session: URLSession

    public init(session: URLSession? = nil) {
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.urlCache = nil
            config.httpCookieStorage = nil
            config.httpShouldSetCookies = false
            config.timeoutIntervalForRequest = 8
            config.timeoutIntervalForResource = 12
            self.session = URLSession(configuration: config)
        }
    }

    private func makeURL(address: String, path: String) throws -> URL {
        guard let normalized = FleetAddressValidator.normalizeAddress(address),
              let url = URL(string: "https://\(normalized)\(path)"),
              url.scheme == "https"
        else {
            throw HostAPIError.invalidEndpoint
        }
        return url
    }

    // MARK: - Read Endpoints

    public func fetchIdentity(address: String, timeout: TimeInterval = 5) async throws -> HostIdentity {
        let url = try makeURL(address: address, path: "/api/v1/identity")
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, httpResponse) = try await perform(request)
        if httpResponse.statusCode == 403 { throw HostAPIError.unauthorized }
        guard httpResponse.statusCode == 200 else {
            throw HostAPIError.incompatible(statusCode: httpResponse.statusCode)
        }
        guard let identity = try? JSONDecoder().decode(HostIdentity.self, from: data),
              FleetAddressValidator.isHostId(identity.hostId),
              FleetAddressValidator.isDisplayName(identity.displayName)
        else {
            throw HostAPIError.incompatible(statusCode: 200)
        }
        return identity
    }

    public func fetchSummary(address: String, expectedHostId: String, timeout: TimeInterval = 5) async throws -> Envelope<HostSummary> {
        try await getEnvelope(address: address, path: "/api/v1/summary", expectedHostId: expectedHostId, timeout: timeout)
    }

    public func fetchStatus(address: String, expectedHostId: String, timeout: TimeInterval = 8) async throws -> Envelope<HostStatus> {
        try await getEnvelope(address: address, path: "/api/v1/status", expectedHostId: expectedHostId, timeout: timeout)
    }

    public func fetchAiLimits(address: String, expectedHostId: String, refresh: Bool = false) async throws -> Envelope<AiLimitsResponse> {
        let path = refresh ? "/api/v1/ai/limits?refresh=1" : "/api/v1/ai/limits"
        return try await getEnvelope(address: address, path: path, expectedHostId: expectedHostId, timeout: 10)
    }

    public func fetchPower(address: String, expectedHostId: String) async throws -> Envelope<PowerResponse> {
        try await getEnvelope(address: address, path: "/api/v1/power", expectedHostId: expectedHostId, timeout: 8)
    }

    public func fetchMachineCapability(address: String, expectedHostId: String) async throws -> Envelope<MachineCapability> {
        try await getEnvelope(address: address, path: "/api/v1/machine", expectedHostId: expectedHostId, timeout: 8)
    }

    private func getEnvelope<T: Codable & Sendable>(
        address: String,
        path: String,
        expectedHostId: String,
        timeout: TimeInterval
    ) async throws -> Envelope<T> {
        let url = try makeURL(address: address, path: path)
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, httpResponse) = try await perform(request)
        if httpResponse.statusCode == 403 { throw HostAPIError.unauthorized }
        guard httpResponse.statusCode == 200 else {
            throw HostAPIError.incompatible(statusCode: httpResponse.statusCode)
        }
        guard let envelope = try? JSONDecoder().decode(Envelope<T>.self, from: data) else {
            throw HostAPIError.incompatible(statusCode: 200)
        }
        if envelope.hostId != expectedHostId {
            throw HostAPIError.wrongHost(expected: expectedHostId, actual: envelope.hostId)
        }
        return envelope
    }

    // MARK: - Mutating Endpoints (Bound to X-Server-Token + X-Homebase-Host; never queued offline)

    public func postAction(
        address: String,
        hostId: String,
        token: String,
        kind: String,
        id: String,
        action: String
    ) async throws -> ActionResult {
        struct Payload: Encodable {
            let kind: String
            let id: String
            let action: String
        }
        let env: Envelope<ActionResult> = try await postEnvelope(
            address: address,
            path: "/api/v1/action",
            hostId: hostId,
            token: token,
            payload: Payload(kind: kind, id: id, action: action)
        )
        return env.data
    }

    public func postMachineAction(
        address: String,
        hostId: String,
        token: String,
        action: String,
        password: String
    ) async throws -> ActionResult {
        struct Payload: Encodable {
            let action: String
            let password: String
        }
        let env: Envelope<ActionResult> = try await postEnvelope(
            address: address,
            path: "/api/v1/machine",
            hostId: hostId,
            token: token,
            payload: Payload(action: action, password: password)
        )
        return env.data
    }

    private func postEnvelope<Body: Encodable, Response: Codable & Sendable>(
        address: String,
        path: String,
        hostId: String,
        token: String,
        payload: Body
    ) async throws -> Envelope<Response> {
        let url = try makeURL(address: address, path: path)
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(token, forHTTPHeaderField: "X-Server-Token")
        request.setValue(hostId, forHTTPHeaderField: "X-Homebase-Host")
        request.httpBody = try JSONEncoder().encode(payload)

        let (data, httpResponse) = try await perform(request)
        if httpResponse.statusCode == 403 { throw HostAPIError.unauthorized }
        if httpResponse.statusCode == 409 {
            throw HostAPIError.wrongHost(expected: hostId, actual: nil)
        }
        if httpResponse.statusCode >= 400 {
            if let errEnv = try? JSONDecoder().decode(ErrorEnvelope.self, from: data) {
                throw HostAPIError.serverError(errEnv.error.message)
            }
            throw HostAPIError.incompatible(statusCode: httpResponse.statusCode)
        }
        guard let envelope = try? JSONDecoder().decode(Envelope<Response>.self, from: data) else {
            throw HostAPIError.incompatible(statusCode: httpResponse.statusCode)
        }
        if envelope.hostId != hostId {
            throw HostAPIError.wrongHost(expected: hostId, actual: envelope.hostId)
        }
        return envelope
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw HostAPIError.incompatible(statusCode: nil)
            }
            return (data, http)
        } catch let apiError as HostAPIError {
            throw apiError
        } catch {
            throw HostAPIError.unreachable(error.localizedDescription)
        }
    }
}
