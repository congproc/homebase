import XCTest
@testable import HomebaseCore

private final class StubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var _handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?
    static var handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))? {
        get { lock.withLock { _handler } }
        set { lock.withLock { _handler = newValue } }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class HostAPIClientTests: XCTestCase {
    private func makeMockClient() -> HostAPIClient {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [StubURLProtocol.self]
        return HostAPIClient(session: URLSession(configuration: cfg))
    }

    override func tearDown() {
        StubURLProtocol.handler = nil
        super.tearDown()
    }

    func testPostActionSendsTokenAndHostBindingHeaders() async throws {
        final class HeaderCapture: @unchecked Sendable {
            private let lock = NSLock()
            var token: String?
            var host: String?
            func record(token: String?, host: String?) {
                lock.withLock {
                    self.token = token
                    self.host = host
                }
            }
        }
        let hostId = "11111111-1111-4111-8111-111111111111"
        let captured = HeaderCapture()

        StubURLProtocol.handler = { req in
            captured.record(
                token: req.value(forHTTPHeaderField: "X-Server-Token"),
                host: req.value(forHTTPHeaderField: "X-Homebase-Host")
            )
            let body = """
            {"protocol":1,"hostId":"\(hostId)","agentVersion":"2.8.0","generatedAt":1700000000000,"data":{"output":"ok"}}
            """.data(using: .utf8)!
            let res = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (res, body)
        }

        let client = makeMockClient()
        let out = try await client.postAction(
            address: "cong-home.tail12345.ts.net:8443",
            hostId: hostId,
            token: "tok-abc",
            kind: "service",
            id: "system:ollama.service",
            action: "restart"
        )
        XCTAssertEqual(out.output, "ok")
        XCTAssertEqual(captured.token, "tok-abc")
        XCTAssertEqual(captured.host, hostId)
    }

    func testSummaryDetectsHostIdentityMismatchAnd403Revocation() async {
        let client = makeMockClient()

        StubURLProtocol.handler = { req in
            let body = """
            {"protocol":1,"hostId":"99999999-9999-4999-8999-999999999999","agentVersion":"2.8.0","generatedAt":1700000000000,"data":{"displayName":"other","uptime":10,"cpu":{"percent":5},"memory":{"percent":20,"used":1,"total":5},"disk":{"percent":30,"used":3,"total":10,"mount":"/"}}}
            """.data(using: .utf8)!
            let res = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (res, body)
        }

        do {
            _ = try await client.fetchSummary(address: "cong-home.tail12345.ts.net:8443", expectedHostId: "11111111-1111-4111-8111-111111111111")
            XCTFail("Expected wrongHost error")
        } catch let err as HostAPIError {
            guard case .wrongHost = err else {
                return XCTFail("Unexpected error: \(err)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        StubURLProtocol.handler = { req in
            let res = HTTPURLResponse(url: req.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
            return (res, Data())
        }

        do {
            _ = try await client.fetchSummary(address: "cong-home.tail12345.ts.net:8443", expectedHostId: "11111111-1111-4111-8111-111111111111")
            XCTFail("Expected unauthorized error")
        } catch let err as HostAPIError {
            XCTAssertEqual(err, .unauthorized)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }
}
