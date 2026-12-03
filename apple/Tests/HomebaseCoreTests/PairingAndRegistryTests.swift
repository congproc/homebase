import XCTest
@testable import HomebaseCore

final class PairingAndRegistryTests: XCTestCase {
    func testValidateTailnetAddressAcceptsMagicDNSAndExpandsShortName() throws {
        XCTAssertEqual(
            try FleetAddressValidator.validateTailnetAddress("https://nas.tail12345.ts.net:8443"),
            "nas.tail12345.ts.net:8443"
        )
        XCTAssertEqual(
            try FleetAddressValidator.validateTailnetAddress("nas", defaultTailnet: "tail12345.ts.net", defaultPort: 8443),
            "nas.tail12345.ts.net:8443"
        )
        XCTAssertThrowsError(try FleetAddressValidator.validateTailnetAddress("192.168.1.50:8443"))
        XCTAssertThrowsError(try FleetAddressValidator.validateTailnetAddress("http://nas.tail12345.ts.net:8443"))
        XCTAssertThrowsError(try FleetAddressValidator.validateTailnetAddress("example.com:8443"))
    }

    func testPairingParserAcceptsFragmentURLAndJSON() throws {
        let link = "https://cong-home.tail12345.ts.net:8443/fleet#pair=v=1&endpoint=https%3A%2F%2Ftruenas-scale.tail12345.ts.net%3A8443&hostId=11111111-1111-4111-8111-111111111111&name=truenas-scale"
        let parsed = try PairingParser.parse(link)
        XCTAssertEqual(parsed.protocolVersion, 1)
        XCTAssertEqual(parsed.address, "truenas-scale.tail12345.ts.net:8443")
        XCTAssertEqual(parsed.hostId, "11111111-1111-4111-8111-111111111111")
        XCTAssertEqual(parsed.displayName, "truenas-scale")

        let json = """
        {"protocol":1,"endpoint":"https://cong-home.tail12345.ts.net:8443","hostId":"22222222-2222-4222-8222-222222222222","displayName":"cong-home"}
        """
        let fromJson = try PairingParser.parse(json)
        XCTAssertEqual(fromJson.hostId, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(fromJson.address, "cong-home.tail12345.ts.net:8443")

        let deepLink = "homebase://pair?v=1&endpoint=https%3A%2F%2Fcong-home.tail12345.ts.net%3A8443&hostId=22222222-2222-4222-8222-222222222222&name=cong-home"
        let fromDeepLink = try PairingParser.parse(deepLink)
        XCTAssertEqual(fromDeepLink.hostId, "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(fromDeepLink.displayName, "cong-home")
    }

    func testRegistryExportImportAndConflictRefusal() throws {
        let hostA = RegisteredHost(
            address: "truenas-scale.tail12345.ts.net:8443",
            hostId: "11111111-1111-4111-8111-111111111111",
            displayName: "truenas-scale",
            label: "NAS",
            addedAt: 1_700_000_000_000
        )
        let exported = try RegistryTransfer.exportJSON(hosts: [hostA], preferredOrigin: "https://cong-home.tail12345.ts.net:8443")
        XCTAssertFalse(exported.contains("token"))
        XCTAssertFalse(exported.contains("password"))

        let freshPlan = try RegistryTransfer.planImport(rawJSON: exported, currentHosts: [])
        XCTAssertEqual(freshPlan.added.count, 1)
        XCTAssertEqual(freshPlan.conflicts.count, 0)
        let imported = RegistryTransfer.applyImport(currentHosts: [], plan: freshPlan)
        XCTAssertEqual(imported.count, 1)

        // Spoofed hostId at same pinned address must be flagged as a conflict and refused.
        let spoofed = exported.replacingOccurrences(
            of: "11111111-1111-4111-8111-111111111111",
            with: "99999999-9999-4999-8999-999999999999"
        )
        let conflictPlan = try RegistryTransfer.planImport(rawJSON: spoofed, currentHosts: imported)
        XCTAssertEqual(conflictPlan.conflicts.count, 1)
        let after = RegistryTransfer.applyImport(currentHosts: imported, plan: conflictPlan)
        XCTAssertEqual(after.first?.hostId, hostA.hostId)
    }
}
