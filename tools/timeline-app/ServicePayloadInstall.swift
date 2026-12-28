import Foundation

// "Install Service Update…" fetches a signed service payload published by the
// Service payload workflow (service-payload.ts writes it) and makes it
// service-payloads/current, which TimelineAgent then runs (ServicePayload.swift).
// Every check here must pass before anything outside .staging changes.

let servicePayloadSignatureDomain = Data("timeline-service-payload\n".utf8)
let servicePayloadPublicKeyName = "TimelineServicePayloadPublicKey"

var servicePayloadReleaseURL: URL {
    guard let url = URL(string: "https://github.com/incognitojam/timeline/releases/download/nightly/service-payload.json") else {
        preconditionFailure("Invalid service payload URL")
    }
    return url
}

struct ServicePayloadError: LocalizedError {
    // An unattended install shows only failures and a wait for a job. It waits
    // on the others too: an up-to-date service until the manifest changes, a
    // hold until it clears.
    enum Kind { case failure, upToDate, waiting, waitingForJob }
    let message: String
    let kind: Kind
    init(_ message: String, kind: Kind = .failure) {
        self.message = message
        self.kind = kind
    }
    var errorDescription: String? { message }
}

// The service payload log's line for an install that did not switch builds.
// Outcomes that are not failures are fixed text and build numbers. Failures
// can quote paths or the configuration check's output, so the line says only
// that one happened; the menu shows why.
func servicePayloadOutcomeLine(_ attempt: String, _ error: Error) -> String {
    guard let error = error as? ServicePayloadError, error.kind != .failure else {
        return "\(attempt) failed; the menu says why"
    }
    return error.kind == .upToDate ? "\(attempt): nothing to install. \(error.message)"
        : "\(attempt) is waiting: \(error.message)"
}

// An unattended install's wait for a job that a restart would waste, such as a
// backup of timeline.db. It lasts while attempts, about a minute apart, keep
// finding one running. Awake time only: a job makes no progress in sleep.
struct ProtectedJobWait {
    static let limit = Duration.seconds(60 * 60)
    static let message = "The service is running a job that would have to start again from the beginning, such as a backup. The update installs when the job finishes, or after waiting \(limit.components.seconds / 60) minutes. To install it now, choose Install Service Update… in Settings."
    private var started: SuspendingClock.Instant?
    var waiting: Bool { started != nil }

    // Throws while the install should wait. `health` is the body of a healthy
    // /api/health reply. No reply, or one from a service too old to report
    // jobs, holds nothing up: the update may be the repair. A missed reply
    // does not restart the hour, though, as the job may still be running.
    mutating func check(unattended: Bool, health: Data?, now: SuspendingClock.Instant = SuspendingClock.now) throws {
        struct Reply: Decodable { let protectedJobRunning: Bool }
        if unattended, health == nil { return }
        let reply = health.flatMap { try? JSONDecoder().decode(Reply.self, from: $0) }
        guard unattended, let reply, reply.protectedJobRunning else {
            started = nil
            return
        }
        let start = started ?? now
        started = start
        guard start.duration(to: now) >= Self.limit else {
            throw ServicePayloadError(Self.message, kind: .waitingForJob)
        }
    }
}

// Ed25519 verification and SHA-256 (lowercase hex). The app uses CryptoKit
// (ServicePayloadCrypto.swift); Linux tests, which have no CryptoKit, use doubles.
struct ServicePayloadCrypto {
    let verify: @Sendable (_ signature: Data, _ message: Data) -> Bool
    let sha256: @Sendable (Data) -> String
}

// The signed manifest. Its fields are read only after its signature verifies.
struct ServicePayloadRelease: Decodable {
    struct Archive: Decodable {
        let name: String
        let size: Int
        let sha256: String
    }
    struct File: Decodable {
        let path: String
        let size: Int
        let sha256: String
    }
    let kind: String
    let arch: String
    let version: String
    let build: Int
    let requiresAppBuild: Int
    let commit: String
    let archive: Archive
    let files: [File]
}

func servicePayloadPublicKey(info: [String: Any]?) throws -> String {
    guard let key = info?[servicePayloadPublicKeyName] as? String, !key.isEmpty else {
        throw ServicePayloadError("This app's Info.plist has no \(servicePayloadPublicKeyName), so it cannot verify service updates.")
    }
    return key
}

// Bytes, not Characters: Character comparison treats canonically equivalent
// Unicode (such as the Kelvin sign and K) as equal.
private let pathBytes = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._@+-".utf8)
// TimelineAgent keeps its trial state in these; a payload must not bring its own.
private let reservedPayloadNames: Set<String> = [".starts", ".rejected"]

private func isPlainRelativePath(_ path: String) -> Bool {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    return parts.allSatisfy { part in
        !part.isEmpty && part != "." && part != ".." && part.utf8.allSatisfy(pathBytes.contains)
    } && !reservedPayloadNames.contains(parts[0].lowercased())
}

private func isBuildName(_ name: String) -> Bool {
    !name.isEmpty && name.utf8.allSatisfy { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }
}

private func isSHA256(_ value: String) -> Bool {
    value.count == 64 && value.allSatisfy { "0123456789abcdef".contains($0) }
}

// Checks 1 to 4: signature first, then kind and arch, then builds.
// `activeBuild` is the build service-payloads/current points at, if any.
func verifyServicePayloadRelease(_ published: Data, crypto: ServicePayloadCrypto, appBuild: Int, activeBuild: Int?) throws -> ServicePayloadRelease {
    struct Envelope: Decodable {
        let manifest: String
        let signature: String
    }
    guard let envelope = try? JSONDecoder().decode(Envelope.self, from: published),
          let manifest = Data(base64Encoded: envelope.manifest),
          let signature = Data(base64Encoded: envelope.signature) else {
        throw ServicePayloadError("The published service update is not a signed manifest.")
    }
    guard crypto.verify(signature, servicePayloadSignatureDomain + manifest) else {
        throw ServicePayloadError("The service update's signature does not verify with this app's key.")
    }
    let release: ServicePayloadRelease
    do {
        release = try JSONDecoder().decode(ServicePayloadRelease.self, from: manifest)
    } catch {
        throw ServicePayloadError("The signed service update manifest is malformed: \(error)")
    }
    guard release.kind == "timeline-service-payload" else {
        throw ServicePayloadError("The signed manifest is a \(release.kind), not a service payload.")
    }
    guard release.arch == "darwin-arm64" else {
        throw ServicePayloadError("The service update is for \(release.arch), not darwin-arm64.")
    }
    guard release.build > appBuild else {
        throw ServicePayloadError("Service build \(release.build) is not newer than this app's build \(appBuild).", kind: .upToDate)
    }
    if let activeBuild, release.build <= activeBuild {
        throw ServicePayloadError("Service build \(release.build) is not newer than the installed service payload, build \(activeBuild).", kind: .upToDate)
    }
    guard release.requiresAppBuild <= appBuild else {
        throw ServicePayloadError("Service build \(release.build) needs app build \(release.requiresAppBuild) or later; this is \(appBuild). Update the app first.", kind: .upToDate)
    }
    guard release.archive.name == "timeline-service-\(release.version).tar.gz", isPlainRelativePath(release.archive.name),
          !release.archive.name.contains("/"), release.archive.size > 0, isSHA256(release.archive.sha256) else {
        throw ServicePayloadError("The signed manifest describes its archive incorrectly.")
    }
    var paths = Set<String>()
    for file in release.files {
        guard isPlainRelativePath(file.path), file.size >= 0, isSHA256(file.sha256),
              paths.insert(file.path.lowercased()).inserted else {
            throw ServicePayloadError("The signed manifest lists an invalid or repeated file: \(file.path)")
        }
    }
    return release
}

// Check 5.
func verifyServicePayloadArchive(_ archive: Data, release: ServicePayloadRelease, crypto: ServicePayloadCrypto) throws {
    guard archive.count == release.archive.size else {
        throw ServicePayloadError("The downloaded archive is \(archive.count) bytes; the manifest says \(release.archive.size).")
    }
    guard crypto.sha256(archive) == release.archive.sha256 else {
        throw ServicePayloadError("The downloaded archive's SHA-256 does not match the manifest.")
    }
}

private func gunzip(_ archive: URL) throws -> Data {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/gzip")
    process.arguments = ["-dc", archive.path]
    let output = Pipe()
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationReason == .exit, process.terminationStatus == 0 else {
        throw ServicePayloadError("The archive could not be decompressed.")
    }
    return data
}

private func octal(_ field: ArraySlice<UInt8>) -> Int? {
    let text = String(decoding: field, as: UTF8.self).trimmingCharacters(in: CharacterSet(charactersIn: "\0 "))
    guard !text.isEmpty, text.allSatisfy({ "01234567".contains($0) }) else { return nil }
    return Int(text, radix: 8)
}

private func cString(_ field: ArraySlice<UInt8>) -> String {
    String(decoding: field.prefix { $0 != 0 }, as: UTF8.self)
}

// Check 6: unpacks the verified archive (a gzipped POSIX ustar of regular files)
// into `destination`, which must not exist yet. Every entry must be a regular
// file at a plain relative path, listed once in the manifest with its size and
// hash, and every listed file must be present.
func extractServicePayload(_ archive: URL, release: ServicePayloadRelease, into destination: URL, crypto: ServicePayloadCrypto) throws {
    let files = FileManager.default
    let tar = [UInt8](try gunzip(archive))
    var expected = Dictionary(uniqueKeysWithValues: release.files.map { ($0.path, $0) })
    try files.createDirectory(at: destination, withIntermediateDirectories: false)
    var offset = 0
    while true {
        guard offset + 512 <= tar.count else { throw ServicePayloadError("The archive ends without an end marker.") }
        let header = tar[offset..<offset + 512]
        if header.allSatisfy({ $0 == 0 }) {
            guard tar.count - offset >= 1024, tar[offset...].allSatisfy({ $0 == 0 }) else {
                throw ServicePayloadError("The archive's end marker is malformed.")
            }
            break
        }
        var sum = 0
        for (index, byte) in header.enumerated() { sum += (148..<156).contains(index) ? 0x20 : Int(byte) }
        guard octal(header.dropFirst(148).prefix(8)) == sum,
              Array(header.dropFirst(257).prefix(8)) == Array("ustar\u{0}00".utf8) else {
            throw ServicePayloadError("The archive is not a valid ustar archive.")
        }
        let name = cString(header.prefix(100))
        let prefix = cString(header.dropFirst(345).prefix(155))
        let path = prefix.isEmpty ? name : "\(prefix)/\(name)"
        let type = header[header.startIndex + 156]
        guard type == UInt8(ascii: "0") || type == 0 else {
            throw ServicePayloadError("The archive entry \(path) is not a regular file.")
        }
        guard isPlainRelativePath(path) else {
            throw ServicePayloadError("The archive entry \(path) is not a plain relative path.")
        }
        guard let file = expected.removeValue(forKey: path) else {
            throw ServicePayloadError("The archive holds \(path), which the manifest does not list or lists once.")
        }
        guard let size = octal(header.dropFirst(124).prefix(12)), offset + 512 + size <= tar.count else {
            throw ServicePayloadError("The archive entry \(path) is truncated.")
        }
        let data = Data(tar[offset + 512..<offset + 512 + size])
        guard data.count == file.size, crypto.sha256(data) == file.sha256 else {
            throw ServicePayloadError("The archive entry \(path) does not match the manifest.")
        }
        let target = destination.appendingPathComponent(path)
        try files.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Refuses an existing path, so a link or a case-folded duplicate cannot be written through.
        try data.write(to: target, options: .withoutOverwriting)
        offset += 512 + (size + 511) / 512 * 512
    }
    guard expected.isEmpty else {
        throw ServicePayloadError("The archive is missing \(expected.keys.sorted().joined(separator: ", ")).")
    }
    // TimelineAgent chooses the payload by payload.json, so it must agree with the signed manifest.
    let manifest = try JSONDecoder().decode(ServicePayloadManifest.self, from: Data(contentsOf: destination.appendingPathComponent("payload.json")))
    guard manifest.build == release.build, manifest.requiresAppBuild == release.requiresAppBuild else {
        throw ServicePayloadError("payload.json does not match the signed manifest.")
    }
    var written = 0
    guard let walk = files.enumerator(at: destination, includingPropertiesForKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey]) else {
        throw ServicePayloadError("Could not list the extracted payload.")
    }
    for case let url as URL in walk {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey])
        if values.isSymbolicLink == true || (values.isRegularFile != true && values.isDirectory != true) {
            throw ServicePayloadError("The extracted payload holds something other than files and directories: \(url.path)")
        }
        if values.isRegularFile == true { written += 1 }
    }
    guard written == release.files.count else {
        throw ServicePayloadError("The extracted payload holds \(written) files; the manifest lists \(release.files.count).")
    }
}

// The name of the payload directory `link` points at, which must be a direct
// child of its own directory however the link spells it ("105", "./105", an absolute path).
private func linkTarget(_ link: URL) throws -> String? {
    let files = FileManager.default
    guard (try? files.attributesOfItem(atPath: link.path)) != nil else { return nil }
    let directory = link.deletingLastPathComponent().standardizedFileURL
    guard let target = try? files.destinationOfSymbolicLink(atPath: link.path) else {
        throw ServicePayloadError("\(link.path) is not a symbolic link; remove it to install service updates.")
    }
    let resolved = URL(fileURLWithPath: target, relativeTo: directory).standardizedFileURL
    guard resolved.deletingLastPathComponent().standardizedFileURL.path == directory.path, isBuildName(resolved.lastPathComponent) else {
        throw ServicePayloadError("\(link.path) points at \(target), not a payload in \(directory.path); remove it to install service updates.")
    }
    return resolved.lastPathComponent
}

// The build service-payloads/current points at, or nil without one.
func activeServicePayloadBuild(in directory: URL) throws -> Int? {
    let current = directory.appendingPathComponent("current")
    guard try linkTarget(current) != nil else { return nil }
    do {
        let data = try Data(contentsOf: current.appendingPathComponent("payload.json"))
        return try JSONDecoder().decode(ServicePayloadManifest.self, from: data).build
    } catch {
        throw ServicePayloadError("The installed service payload's payload.json is unreadable (\(error.localizedDescription)). Remove \(current.path) to install service updates.")
    }
}

// current's trial while it is unfinished: the launcher would run it (newer
// than the app, needing no newer app, not rejected) and it has not reached
// health (the service deletes .starts when it does). An app that quits during
// the health wait leaves one; `started` is false if it quit before the restart.
struct PendingServicePayloadTrial: Equatable {
    let build: Int
    let started: Bool
}

func pendingServicePayloadTrial(in directory: URL, appBuild: Int) throws -> PendingServicePayloadTrial? {
    guard try activeServicePayloadBuild(in: directory) != nil else { return nil }
    let payload = directory.appendingPathComponent("current")
    let files = FileManager.default
    let manifest = try JSONDecoder().decode(ServicePayloadManifest.self,
                                            from: Data(contentsOf: payload.appendingPathComponent("payload.json")))
    guard manifest.build > appBuild, manifest.requiresAppBuild <= appBuild,
          !files.fileExists(atPath: payload.appendingPathComponent(".rejected").path),
          let starts = try? String(contentsOf: payload.appendingPathComponent(".starts"), encoding: .utf8) else { return nil }
    // The launcher counts an unreadable start count as used up, so as started.
    return PendingServicePayloadTrial(build: manifest.build, started: starts.trimmingCharacters(in: .whitespacesAndNewlines) != "0")
}

private func replaceLink(_ link: URL, with target: String) throws {
    let temporary = link.deletingLastPathComponent().appendingPathComponent(".\(link.lastPathComponent).new")
    try? FileManager.default.removeItem(at: temporary)
    try FileManager.default.createSymbolicLink(atPath: temporary.path, withDestinationPath: target)
    guard rename(temporary.path, link.path) == 0 else {
        throw ServicePayloadError("Could not replace \(link.path): \(String(cString: strerror(errno)))")
    }
}

// Moves a verified payload to service-payloads/<build> and points current at
// it. The old current becomes previous only if it has reached health: the
// service deletes .starts when it does, and a new payload starts with one.
func activateServicePayload(_ staged: URL, build: Int, in directory: URL) throws {
    let files = FileManager.default
    let current = directory.appendingPathComponent("current")
    let previous = directory.appendingPathComponent("previous")
    let old = try linkTarget(current)
    // Checked again here, just before switching: another install may have
    // switched current since this payload's manifest was verified.
    if let active = try activeServicePayloadBuild(in: directory), build <= active {
        throw ServicePayloadError("Service build \(build) is not newer than the installed service payload, build \(active).", kind: .upToDate)
    }
    let name = String(build)
    let destination = directory.appendingPathComponent(name)
    if (try? files.attributesOfItem(atPath: destination.path)) != nil {
        guard old != name, try linkTarget(previous) != name else {
            throw ServicePayloadError("Service build \(build) is already installed.")
        }
        // Left by an install that stopped before switching current.
        try files.removeItem(at: destination)
    }
    try Data("0\n".utf8).write(to: staged.appendingPathComponent(".starts"), options: .withoutOverwriting)
    try files.moveItem(at: staged, to: destination)
    let oldPayload = old.map { directory.appendingPathComponent($0) }
    if let old, let oldPayload, !files.fileExists(atPath: oldPayload.appendingPathComponent(".rejected").path),
       !files.fileExists(atPath: oldPayload.appendingPathComponent(".starts").path) {
        try replaceLink(previous, with: old)
    }
    try replaceLink(current, with: name)
}

// Marks a payload as failed so TimelineAgent starts previous or the bundle.
func rejectServicePayload(build: Int, in directory: URL) throws {
    try Data().write(to: directory.appendingPathComponent(String(build)).appendingPathComponent(".rejected"))
}

// Removes installed payload directories other than current's and previous's.
func pruneServicePayloads(in directory: URL) throws {
    let files = FileManager.default
    let keep = Set([try linkTarget(directory.appendingPathComponent("current")), try linkTarget(directory.appendingPathComponent("previous"))].compactMap { $0 })
    for name in try files.contentsOfDirectory(atPath: directory.path) where isBuildName(name) && !keep.contains(name) {
        let url = directory.appendingPathComponent(name)
        guard try files.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType == .typeDirectory else { continue }
        try files.removeItem(at: url)
    }
}
