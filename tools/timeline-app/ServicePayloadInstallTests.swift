import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    .appendingPathComponent("service-payload-install-tests", isDirectory: true)
let files = FileManager.default

func check(_ value: Bool, _ message: String) {
    if !value { fatalError(message) }
}

// Every refusal is a failure unless said otherwise: an unattended install
// shows failures, and only waits quietly on the other kinds.
func refuses(_ message: String, containing expected: String, kind: ServicePayloadError.Kind = .failure, _ body: () throws -> Void) {
    do {
        try body()
        fatalError("Not refused: \(message)")
    } catch {
        let text = error.localizedDescription
        check(text.contains(expected), "\(message): expected \"\(expected)\" in \"\(text)\"")
        check((error as? ServicePayloadError)?.kind ?? .failure == kind, "\(message): expected a \(kind) refusal")
    }
}

func tool(_ path: String, _ arguments: [String]) -> Data {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = arguments
    let output = Pipe()
    process.standardOutput = output
    try! process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    check(process.terminationStatus == 0, "\(path) failed")
    return data
}

// Run from tools/timeline-app, as test-portable.sh and smoke.sh do.
let appInfo = try! PropertyListSerialization.propertyList(
    from: Data(contentsOf: URL(fileURLWithPath: "Info.plist")), format: nil) as? [String: Any]

// TEST KEY ONLY: the RFC 8032 section 7.1 test 1 key pair, public and never used for releases.
let testSeed = Data(base64Encoded: "nWGxne/9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A=")!
let testPublicKey = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="

#if canImport(CryptoKit)
let crypto = try! ServicePayloadCrypto.cryptoKit(publicKey: testPublicKey)
func sign(_ message: Data) -> Data {
    try! Curve25519.Signing.PrivateKey(rawRepresentation: testSeed).signature(for: message)
}
#else
// Linux has no CryptoKit: a stand-in signature is the message's hash.
@Sendable func sha256(_ data: Data) -> String {
    let file = root.appendingPathComponent("hash-input")
    try! data.write(to: file)
    return String(String(decoding: tool("/usr/bin/sha256sum", [file.path]), as: UTF8.self).prefix(64))
}
let crypto = ServicePayloadCrypto(verify: { signature, message in signature == Data(sha256(message).utf8) }, sha256: sha256)
func sign(_ message: Data) -> Data { Data(crypto.sha256(message).utf8) }
#endif

func published(_ manifest: Data, signature: Data? = nil) -> Data {
    let envelope = [
        "manifest": manifest.base64EncodedString(),
        "signature": (signature ?? sign(servicePayloadSignatureDomain + manifest)).base64EncodedString(),
    ]
    return try! JSONSerialization.data(withJSONObject: envelope)
}

func manifest(build: Int = 105, requires: Int = 100, files list: [(String, Data)] = [], archive: Data = Data([1]),
              edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var value: [String: Any] = [
        "kind": "timeline-service-payload", "arch": "darwin-arm64", "version": "0.0.1-edge.\(build)",
        "build": build, "requiresAppBuild": requires, "commit": String(repeating: "a", count: 40),
        "archive": ["name": "timeline-service-0.0.1-edge.\(build).tar.gz", "size": archive.count, "sha256": crypto.sha256(archive)],
        "files": list.map { ["path": $0.0, "size": $0.1.count, "sha256": crypto.sha256($0.1)] },
    ]
    edit(&value)
    return try! JSONSerialization.data(withJSONObject: value)
}

func release(_ manifest: Data, appBuild: Int = 100, activeBuild: Int? = nil) throws -> ServicePayloadRelease {
    try verifyServicePayloadRelease(published(manifest), crypto: crypto, appBuild: appBuild, activeBuild: activeBuild)
}

struct Entry {
    var path: String
    var data = Data()
    var type = UInt8(ascii: "0")
    var link = ""
}

func field(_ header: inout [UInt8], _ offset: Int, _ text: String) {
    header.replaceSubrange(offset..<offset + text.utf8.count, with: Array(text.utf8))
}

func octalField(_ value: Int, width: Int) -> String {
    let digits = String(value, radix: 8)
    return String(repeating: "0", count: width - 1 - digits.count) + digits + "\0"
}

// A gzipped ustar archive written directly, so tests can hold entries real tar tools would refuse to make.
func archive(_ entries: [Entry], name: String) -> URL {
    var tar = [UInt8]()
    for entry in entries {
        var header = [UInt8](repeating: 0, count: 512)
        field(&header, 0, entry.path)
        field(&header, 100, octalField(0o644, width: 8))
        field(&header, 108, octalField(0, width: 8))
        field(&header, 116, octalField(0, width: 8))
        field(&header, 124, octalField(entry.data.count, width: 12))
        field(&header, 136, octalField(0, width: 12))
        header[156] = entry.type
        field(&header, 157, entry.link)
        field(&header, 257, "ustar\u{0}00")
        field(&header, 148, "        ")
        field(&header, 148, octalField(header.reduce(0) { $0 + Int($1) }, width: 7) + " ")
        tar += header + entry.data
        tar += [UInt8](repeating: 0, count: (512 - entry.data.count % 512) % 512)
    }
    tar += [UInt8](repeating: 0, count: 1024)
    let url = root.appendingPathComponent("\(name).tar")
    try! Data(tar).write(to: url)
    _ = tool("/usr/bin/gzip", ["-nf", url.path])
    return root.appendingPathComponent("\(name).tar.gz")
}

let payloadJSON = Data(#"{"build": 105, "requiresAppBuild": 100}"#.utf8)
let serviceJS = Data("console.log('service')\n".utf8)
let good: [(String, Data)] = [("payload.json", payloadJSON), ("runtime/service.js", serviceJS)]

// Extracts `entries` against a manifest listing `listed`, into a fresh directory.
func extract(_ entries: [Entry], listed: [(String, Data)] = good, name: String) throws -> URL {
    let url = archive(entries, name: name)
    let verified = try release(manifest(files: listed, archive: try Data(contentsOf: url)))
    let destination = root.appendingPathComponent(name, isDirectory: true)
    try extractServicePayload(url, release: verified, into: destination, crypto: crypto)
    return destination
}

func goodEntries() -> [Entry] { good.map { Entry(path: $0.0, data: $0.1) } }

func scenario(_ name: String) throws -> URL {
    let directory = root.appendingPathComponent(name, isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}

func installed(_ directory: URL, _ build: Int) throws -> URL {
    let payload = directory.appendingPathComponent(".staged-\(build)", isDirectory: true)
    try files.createDirectory(at: payload, withIntermediateDirectories: true)
    try Data(#"{"build": \#(build), "requiresAppBuild": 100}"#.utf8).write(to: payload.appendingPathComponent("payload.json"))
    return payload
}

func target(_ directory: URL, _ link: String) -> String? {
    try? files.destinationOfSymbolicLink(atPath: directory.appendingPathComponent(link).path)
}

@main
struct ServicePayloadInstallTests {
    static func main() throws {
        try? files.removeItem(at: root)
        try files.createDirectory(at: root, withIntermediateDirectories: true)

        #if canImport(CryptoKit)
        // Signed by service-payload.ts with node:crypto (scripts/service-payload.test.ts checks the same bytes).
        let vector = Data("""
        {"manifest": "ewogICJraW5kIjogInRpbWVsaW5lLXNlcnZpY2UtcGF5bG9hZCIsCiAgImFyY2giOiAiZGFyd2luLWFybTY0IiwKICAidmVyc2lvbiI6ICIwLjAuMS1lZGdlLjIiLAogICJidWlsZCI6IDIsCiAgInJlcXVpcmVzQXBwQnVpbGQiOiAxLAogICJjb21taXQiOiAiMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCIsCiAgImFyY2hpdmUiOiB7CiAgICAibmFtZSI6ICJ0aW1lbGluZS1zZXJ2aWNlLTAuMC4xLWVkZ2UuMi50YXIuZ3oiLAogICAgInNpemUiOiAxLAogICAgInNoYTI1NiI6ICIwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwIgogIH0sCiAgImZpbGVzIjogW10KfQo=",
         "signature": "I3LXZK3naQaFUVM6qYcIfUCNlmryfRxE/KP8Y1tuSXalEFrKZCbVR/GlbGKFqRm9DP9uo9dSfxbI+NutWLGgBg=="}
        """.utf8)
        let fromNode = try verifyServicePayloadRelease(vector, crypto: crypto, appBuild: 1, activeBuild: nil)
        check(fromNode.build == 2 && fromNode.version == "0.0.1-edge.2", "A node:crypto signature verifies with CryptoKit")
        let tampered = Data(String(decoding: vector, as: UTF8.self).replacingOccurrences(of: "I3LX", with: "I3LY").utf8)
        refuses("A changed node:crypto signature", containing: "signature") {
            _ = try verifyServicePayloadRelease(tampered, crypto: crypto, appBuild: 1, activeBuild: nil)
        }
        refuses("A malformed public key", containing: "not a base64 Ed25519") { _ = try ServicePayloadCrypto.cryptoKit(publicKey: "AAAA") }
        // The app's own key refuses a manifest signed by any other key, such as the test key.
        let appCrypto = try ServicePayloadCrypto.cryptoKit(publicKey: servicePayloadPublicKey(info: appInfo))
        refuses("A manifest signed by another key", containing: "signature") {
            _ = try verifyServicePayloadRelease(vector, crypto: appCrypto, appBuild: 1, activeBuild: nil)
        }
        #endif

        refuses("No embedded key", containing: "has no TimelineServicePayloadPublicKey") { _ = try servicePayloadPublicKey(info: [:]) }
        refuses("An empty embedded key", containing: "has no") { _ = try servicePayloadPublicKey(info: ["TimelineServicePayloadPublicKey": ""]) }
        check(try servicePayloadPublicKey(info: ["TimelineServicePayloadPublicKey": testPublicKey]) == testPublicKey, "The embedded key is read")
        let appKey = try servicePayloadPublicKey(info: appInfo)
        check(Data(base64Encoded: appKey)?.count == 32 && appKey != testPublicKey, "Info.plist embeds a 32-byte release key, not the test key")

        // Checks 1 to 4.
        check(try release(manifest()).build == 105, "A signed, newer, compatible manifest is accepted")
        let other = manifest(build: 106)
        refuses("A signature over another manifest", containing: "signature") {
            _ = try verifyServicePayloadRelease(published(manifest(), signature: sign(servicePayloadSignatureDomain + other)), crypto: crypto, appBuild: 100, activeBuild: nil)
        }
        refuses("A signature without the domain prefix", containing: "signature") {
            _ = try verifyServicePayloadRelease(published(manifest(), signature: sign(manifest())), crypto: crypto, appBuild: 100, activeBuild: nil)
        }
        refuses("An unsigned manifest", containing: "not a signed manifest") {
            _ = try verifyServicePayloadRelease(manifest(), crypto: crypto, appBuild: 100, activeBuild: nil)
        }
        refuses("Another kind", containing: "not a service payload") { _ = try release(manifest { $0["kind"] = "sparkle" }) }
        refuses("Another arch", containing: "not darwin-arm64") { _ = try release(manifest { $0["arch"] = "darwin-x86_64" }) }
        refuses("A build equal to the app's", containing: "not newer than this app", kind: .upToDate) { _ = try release(manifest(), appBuild: 105) }
        refuses("A build older than the app's", containing: "not newer than this app", kind: .upToDate) { _ = try release(manifest(), appBuild: 110) }
        refuses("A build equal to the active payload's", containing: "installed service payload", kind: .upToDate) { _ = try release(manifest(), activeBuild: 105) }
        refuses("A build older than the active payload's", containing: "installed service payload", kind: .upToDate) { _ = try release(manifest(), activeBuild: 107) }
        refuses("A payload needing a newer app", containing: "needs app build 101", kind: .upToDate) { _ = try release(manifest(requires: 101)) }

        // The log records an up-to-date check as such, and a failure without its text.
        func outcome(_ body: () throws -> Void) -> String {
            do { try body(); return "" } catch { return servicePayloadOutcomeLine("Automatic service update", error) }
        }
        let current = outcome { _ = try release(manifest(), activeBuild: 105) }
        check(current == "Automatic service update: nothing to install. Service build 105 is not newer than the installed service payload, build 105.", current)
        let unsigned = outcome { _ = try release(published(Data("{}".utf8), signature: Data([1]))) }
        check(unsigned == "Automatic service update failed; the menu says why", unsigned)

        // An unattended install waits for a job a restart would waste.
        let running = Data(#"{"status": "healthy", "protectedJobRunning": true}"#.utf8)
        let idle = Data(#"{"status": "healthy", "protectedJobRunning": false}"#.utf8)
        let start = SuspendingClock.now
        var wait = ProtectedJobWait()
        func waits(_ message: String, minute: Int) {
            refuses(message, containing: "after waiting 60 minutes", kind: .waitingForJob) {
                try wait.check(unattended: true, health: running, now: start.advanced(by: .seconds(minute * 60)))
            }
            check(wait.waiting, "\(message): the menu says so")
        }
        func goesAhead(_ message: String, minute: Int, unattended: Bool = true, health: Data?, stillWaiting: Bool = false) throws {
            try wait.check(unattended: unattended, health: health, now: start.advanced(by: .seconds(minute * 60)))
            check(wait.waiting == stillWaiting, "\(message): the wait \(stillWaiting ? "lasts until the install ends" : "is over")")
        }
        try goesAhead("No job running", minute: 0, health: idle)
        try goesAhead("A service that does not answer", minute: 0, health: nil)
        waits("A job running", minute: 1)
        waits("A job still running", minute: 37)
        try goesAhead("The job finished", minute: 38, health: idle)
        waits("A later job, timed from its own start", minute: 90)
        waits("A job just inside the limit", minute: 149)
        try goesAhead("The limit passed", minute: 150, health: running, stillWaiting: true)
        try goesAhead("The limit passed, checked again before switching", minute: 151, health: running, stillWaiting: true)
        try goesAhead("A manual install", minute: 152, unattended: false, health: running)
        waits("A job after a manual install", minute: 153)
        try goesAhead("A missed reply during a wait", minute: 154, health: nil, stillWaiting: true)
        waits("The same job once the service answers", minute: 155)
        try goesAhead("The limit passed, counted from before the missed reply", minute: 213, health: running, stillWaiting: true)
        try goesAhead("An older service", minute: 214, health: Data(#"{"status": "healthy"}"#.utf8))
        waits("A job after an update", minute: 215)
        try goesAhead("A reply that is not JSON", minute: 216, health: Data("healthy".utf8))
        let waiting = outcome { try wait.check(unattended: true, health: running) }
        check(waiting.hasPrefix("Automatic service update is waiting: The service is running a job"), waiting)

        refuses("An archive not named for its version", containing: "archive incorrectly") {
            _ = try release(manifest { $0["archive"] = ["name": "../x.tar.gz", "size": 1, "sha256": String(repeating: "0", count: 64)] })
        }
        refuses("A listed path escaping the payload", containing: "invalid or repeated") { _ = try release(manifest(files: [("../escape", Data())])) }
        refuses("A file listed twice", containing: "invalid or repeated") { _ = try release(manifest(files: [("a.js", Data()), ("A.js", Data())])) }
        refuses("A malformed signed manifest", containing: "malformed") { _ = try release(manifest { $0["build"] = "105" }) }

        // Check 5.
        let archiveData = Data("archive".utf8)
        let forArchive = try release(manifest(archive: archiveData))
        try verifyServicePayloadArchive(archiveData, release: forArchive, crypto: crypto)
        refuses("A truncated download", containing: "bytes") { try verifyServicePayloadArchive(archiveData.dropLast(), release: forArchive, crypto: crypto) }
        refuses("A changed download", containing: "SHA-256") { try verifyServicePayloadArchive(Data("ARCHIVE".utf8), release: forArchive, crypto: crypto) }

        // Check 6.
        let extracted = try extract(goodEntries(), name: "good")
        check(try Data(contentsOf: extracted.appendingPathComponent("runtime/service.js")) == serviceJS, "A listed archive extracts")
        refuses("An extra file", containing: "does not list") { _ = try extract(goodEntries() + [Entry(path: "extra.js")], name: "extra") }
        refuses("A missing file", containing: "missing runtime/service.js") { _ = try extract([goodEntries()[0]], name: "missing") }
        refuses("A file listed with other contents", containing: "does not match") {
            _ = try extract(goodEntries(), listed: [good[0], ("runtime/service.js", Data("other".utf8))], name: "changed")
        }
        refuses("A symlink", containing: "not a regular file") {
            _ = try extract(goodEntries() + [Entry(path: "link", type: UInt8(ascii: "2"), link: "/etc")], listed: good + [("link", Data())], name: "symlink")
        }
        refuses("A hard link", containing: "not a regular file") {
            _ = try extract(goodEntries() + [Entry(path: "hard", type: UInt8(ascii: "1"), link: "payload.json")], listed: good + [("hard", Data())], name: "hardlink")
        }
        refuses("A directory entry", containing: "not a regular file") {
            _ = try extract([Entry(path: "runtime/", type: UInt8(ascii: "5"))] + goodEntries(), name: "directory")
        }
        refuses("An extended header", containing: "not a regular file") {
            _ = try extract([Entry(path: "pax", data: Data("30 path=../../outside/evil.js\n".utf8), type: UInt8(ascii: "x"))] + goodEntries(), name: "pax")
        }
        refuses("A path escaping the payload", containing: "plain relative path") {
            _ = try extract(goodEntries() + [Entry(path: "../escape.js")], name: "escape")
        }
        check(!files.fileExists(atPath: root.appendingPathComponent("escape.js").path), "Nothing is written outside the payload")
        refuses("A Kelvin sign standing in for K", containing: "invalid or repeated") { _ = try release(manifest(files: [("\u{212A}.js", Data())])) }
        refuses("The launcher's start count", containing: "invalid or repeated") { _ = try release(manifest(files: [(".starts", Data())])) }
        refuses("The launcher's rejection marker", containing: "plain relative path") {
            _ = try extract(goodEntries() + [Entry(path: ".REJECTED")], listed: good, name: "reserved")
        }
        refuses("An absolute path", containing: "plain relative path") { _ = try extract(goodEntries() + [Entry(path: "/tmp/evil.js")], name: "absolute") }
        refuses("A file twice", containing: "lists once") { _ = try extract(goodEntries() + [goodEntries()[1]], name: "twice") }
        refuses("A payload.json that disagrees", containing: "payload.json does not match") {
            let wrong = Data(#"{"build": 999, "requiresAppBuild": 1}"#.utf8)
            _ = try extract([Entry(path: "payload.json", data: wrong), goodEntries()[1]], listed: [("payload.json", wrong), good[1]], name: "disagrees")
        }
        refuses("An archive without an end marker", containing: "end") {
            let url = archive(goodEntries(), name: "cut")
            _ = tool("/usr/bin/gzip", ["-dkf", url.path])
            let tar = try Data(contentsOf: root.appendingPathComponent("cut.tar"))
            try tar.prefix(tar.count - 1024).write(to: root.appendingPathComponent("cut.tar"))
            _ = tool("/usr/bin/gzip", ["-nf", root.appendingPathComponent("cut.tar").path])
            let verified = try release(manifest(files: good, archive: try Data(contentsOf: url)))
            try extractServicePayload(url, release: verified, into: root.appendingPathComponent("cut", isDirectory: true), crypto: crypto)
        }

        // An archive from the system tar, as the workflow makes one.
        let source = try scenario("tar-source")
        try files.createDirectory(at: source.appendingPathComponent("runtime"), withIntermediateDirectories: true)
        for (path, data) in good { try data.write(to: source.appendingPathComponent(path)) }
        let systemTar = root.appendingPathComponent("system.tar.gz")
        _ = tool("/bin/sh", ["-c", "cd \"$0\" && tar --format=ustar -cf - payload.json runtime/service.js | gzip -n > \"$1\"", source.path, systemTar.path])
        let fromTar = try release(manifest(files: good, archive: try Data(contentsOf: systemTar)))
        try extractServicePayload(systemTar, release: fromTar, into: root.appendingPathComponent("system", isDirectory: true), crypto: crypto)

        // Swap. The service deletes .starts when it reaches health.
        func healthy(_ directory: URL, _ build: Int) throws {
            try files.removeItem(at: directory.appendingPathComponent("\(build)/.starts"))
        }
        let payloads = try scenario("payloads")
        check(try activeServicePayloadBuild(in: payloads) == nil, "No current link means no active payload")
        try activateServicePayload(try installed(payloads, 105), build: 105, in: payloads)
        check(target(payloads, "current") == "105" && target(payloads, "previous") == nil, "The first payload becomes current")
        check(try activeServicePayloadBuild(in: payloads) == 105, "The active build is current's")
        check(selectServicePayload(in: payloads, appBuild: 100) { _ in }?.lastPathComponent == "105", "TimelineAgent runs the installed payload")
        check(try String(contentsOf: payloads.appendingPathComponent("105/.starts"), encoding: .utf8) == "1\n", "A new payload's trial starts at zero")
        try healthy(payloads, 105)
        try activateServicePayload(try installed(payloads, 106), build: 106, in: payloads)
        check(target(payloads, "current") == "106" && target(payloads, "previous") == "105", "A healthy old current becomes previous")
        try activateServicePayload(try installed(payloads, 107), build: 107, in: payloads)
        check(target(payloads, "current") == "107" && target(payloads, "previous") == "105", "A current that never reached health does not become previous")
        try healthy(payloads, 107)
        try rejectServicePayload(build: 107, in: payloads)
        try activateServicePayload(try installed(payloads, 108), build: 108, in: payloads)
        check(target(payloads, "current") == "108" && target(payloads, "previous") == "105", "A rejected current does not become previous")
        // An app that quit during the health wait leaves the trial to finish.
        check(try pendingServicePayloadTrial(in: payloads, appBuild: 100) == PendingServicePayloadTrial(build: 108, started: false),
              "A current switched to but not yet started has a pending trial that has not started")
        try Data("1\n".utf8).write(to: payloads.appendingPathComponent("108/.starts"))
        check(try pendingServicePayloadTrial(in: payloads, appBuild: 100) == PendingServicePayloadTrial(build: 108, started: true),
              "A current started without reaching health has a started trial")
        check(try pendingServicePayloadTrial(in: payloads, appBuild: 108) == nil, "A payload no newer than the app never runs, so has no trial")
        check(try pendingServicePayloadTrial(in: payloads, appBuild: 99) == nil, "A payload needing a newer app never runs, so has no trial")
        let rejected108 = payloads.appendingPathComponent("108/.rejected")
        try Data().write(to: rejected108)
        check(try pendingServicePayloadTrial(in: payloads, appBuild: 100) == nil, "A rejected current has no pending trial")
        try files.removeItem(at: rejected108)
        refuses("Reinstalling current", containing: "not newer than the installed service payload, build 108", kind: .upToDate) {
            try activateServicePayload(try installed(payloads, 108), build: 108, in: payloads)
        }
        try files.removeItem(at: payloads.appendingPathComponent(".staged-108"))
        // Another install switched current after this payload was verified.
        refuses("Activating a build older than current", containing: "not newer than the installed service payload, build 108", kind: .upToDate) {
            try activateServicePayload(try installed(payloads, 106), build: 106, in: payloads)
        }
        check(target(payloads, "current") == "108", "A refused activation leaves current alone")
        try files.removeItem(at: payloads.appendingPathComponent(".staged-106"))
        let leftover = payloads.appendingPathComponent("109", isDirectory: true)
        try files.createDirectory(at: leftover, withIntermediateDirectories: true)
        try healthy(payloads, 108)
        check(try pendingServicePayloadTrial(in: payloads, appBuild: 100) == nil, "A current that reached health has no pending trial")
        try activateServicePayload(try installed(payloads, 109), build: 109, in: payloads)
        check(files.fileExists(atPath: payloads.appendingPathComponent("109/payload.json").path), "A leftover directory for the build is replaced")
        try files.createDirectory(at: payloads.appendingPathComponent(".staging"), withIntermediateDirectories: true)
        try pruneServicePayloads(in: payloads)
        let remaining = Set(try files.contentsOfDirectory(atPath: payloads.path))
        check(remaining == ["current", "previous", "108", "109", ".staging"], "Pruning keeps only current, previous and other names: \(remaining.sorted())")

        // Links made by hand may spell the same payload differently.
        let spelled = try scenario("spelled-links")
        for build in [104, 105, 106] { try files.createDirectory(at: spelled.appendingPathComponent("\(build)"), withIntermediateDirectories: true) }
        try Data(#"{"build": 106, "requiresAppBuild": 100}"#.utf8).write(to: spelled.appendingPathComponent("106/payload.json"))
        try files.createSymbolicLink(atPath: spelled.appendingPathComponent("current").path, withDestinationPath: spelled.appendingPathComponent("106").path)
        try files.createSymbolicLink(atPath: spelled.appendingPathComponent("previous").path, withDestinationPath: "./105/")
        check(try activeServicePayloadBuild(in: spelled) == 106, "An absolute current link is read")
        try pruneServicePayloads(in: spelled)
        check(Set(try files.contentsOfDirectory(atPath: spelled.path)) == ["current", "previous", "105", "106"], "Pruning keeps payloads however their links are spelled")
        try activateServicePayload(try installed(spelled, 107), build: 107, in: spelled)
        check(target(spelled, "previous") == "106", "previous is written as the bare build name")

        let outside = try scenario("outside-current")
        try files.createSymbolicLink(atPath: outside.appendingPathComponent("current").path, withDestinationPath: "../payloads/108")
        refuses("A current outside the payload directory", containing: "not a payload in") { _ = try activeServicePayloadBuild(in: outside) }
        refuses("Pruning beside a current outside the payload directory", containing: "not a payload in") { try pruneServicePayloads(in: outside) }

        let plain = try scenario("plain-current")
        try files.createDirectory(at: plain.appendingPathComponent("current"), withIntermediateDirectories: true)
        refuses("A current that is not a link", containing: "not a symbolic link") { _ = try activeServicePayloadBuild(in: plain) }
        let dangling = try scenario("dangling-current")
        try files.createSymbolicLink(atPath: dangling.appendingPathComponent("current").path, withDestinationPath: "999")
        refuses("A current pointing nowhere", containing: "Remove") { _ = try activeServicePayloadBuild(in: dangling) }

        try files.removeItem(at: root)
        print("ServicePayloadInstall tests passed")
    }
}
