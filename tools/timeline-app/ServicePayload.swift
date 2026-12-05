import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

// A service payload is a newer copy of the service's JavaScript and web app in
// service-payloads/<build>/, built by `build:service --payload`. TimelineAgent
// picks one at every service start; the bundled native parts run it.
struct ServicePayloadManifest: Decodable {
    let build: Int
    let requiresAppBuild: Int
}

// Starts without the service reaching health (it deletes .starts when it does)
// before a payload is rejected and the next candidate runs.
let servicePayloadStartLimit = 3

// One timestamped line per payload choice at a service start and per install
// outcome, in a log of their own: service.error.log has no timestamps and is
// mostly the service's errors. Callers pass fixed text and build numbers only,
// never paths or error descriptions. One append per line, so the launcher and
// the app cannot overwrite each other; nonblocking, so a FIFO in its place
// cannot hold up a service start.
func logServicePayloadEvent(_ message: String) {
    let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/timeline")
    try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
    let fd = open(logs.appendingPathComponent("service-payloads.log").path, O_WRONLY | O_CREAT | O_APPEND | O_NONBLOCK | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { return }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return }
    let line = Array("\(ISO8601DateFormatter().string(from: Date())) \(message)\n".utf8)
    _ = line.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
}

func servicePayloadsDirectory(data: URL = timelineDataDirectory()) -> URL {
    data.appendingPathComponent("service-payloads", isDirectory: true)
}

func bundleBuild(infoPlist: URL) throws -> Int {
    let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: infoPlist), format: nil)
    guard let value = (info as? [String: Any])?["CFBundleVersion"] as? String, let build = Int(value) else {
        throw NSError(domain: "TimelineAgent", code: 1, userInfo: [NSLocalizedDescriptionKey: "No numeric CFBundleVersion in \(infoPlist.path)"])
    }
    return build
}

// Returns the payload directory this start runs, or nil for the bundled
// service. Each call counts as one start of the payload it returns.
func selectServicePayload(in directory: URL, appBuild: Int, log: (String) -> Void) -> URL? {
    let files = FileManager.default
    for name in ["current", "previous"] {
        let link = directory.appendingPathComponent(name)
        guard files.fileExists(atPath: link.path) else { continue }
        let payload = link.resolvingSymlinksInPath()
        let manifest: ServicePayloadManifest
        do {
            let data = try Data(contentsOf: payload.appendingPathComponent("payload.json"))
            manifest = try JSONDecoder().decode(ServicePayloadManifest.self, from: data)
        } catch {
            log("Ignoring the \(name) service payload: unreadable payload.json")
            continue
        }
        guard manifest.build > appBuild else {
            log("Ignoring service payload \(manifest.build): not newer than app build \(appBuild)")
            continue
        }
        guard manifest.requiresAppBuild <= appBuild else {
            log("Ignoring service payload \(manifest.build): it requires app build \(manifest.requiresAppBuild), this is \(appBuild)")
            continue
        }
        let rejected = payload.appendingPathComponent(".rejected")
        guard !files.fileExists(atPath: rejected.path) else {
            log("Ignoring service payload \(manifest.build): rejected earlier")
            continue
        }
        let startsURL = payload.appendingPathComponent(".starts")
        var starts = 0
        var unreadable = false
        if files.fileExists(atPath: startsURL.path) {
            // An unreadable count is treated as exhausted rather than as zero.
            let count = (try? String(contentsOf: startsURL, encoding: .utf8))
                .flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            unreadable = count == nil
            starts = count ?? servicePayloadStartLimit
        }
        do {
            if starts >= servicePayloadStartLimit {
                try Data().write(to: rejected)
                log(unreadable ? "Rejecting service payload \(manifest.build): unreadable start count"
                    : "Rejecting service payload \(manifest.build): \(starts) starts without health")
                continue
            }
            try Data("\(starts + 1)\n".utf8).write(to: startsURL, options: .atomic)
        } catch {
            log("Ignoring service payload \(manifest.build): could not record its start")
            continue
        }
        log("Starting service payload \(manifest.build), start \(starts + 1) of \(servicePayloadStartLimit) before health")
        return payload
    }
    log("Starting the bundled service, app build \(appBuild)")
    return nil
}
