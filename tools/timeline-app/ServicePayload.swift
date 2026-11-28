import Foundation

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
            log("Ignoring service payload \(payload.path): unreadable payload.json: \(error)")
            continue
        }
        guard manifest.build > appBuild else {
            log("Ignoring service payload \(payload.path): build \(manifest.build) is not newer than app build \(appBuild)")
            continue
        }
        guard manifest.requiresAppBuild <= appBuild else {
            log("Ignoring service payload \(payload.path): it requires app build \(manifest.requiresAppBuild), this is \(appBuild)")
            continue
        }
        let rejected = payload.appendingPathComponent(".rejected")
        guard !files.fileExists(atPath: rejected.path) else {
            log("Ignoring service payload \(payload.path): rejected after \(servicePayloadStartLimit) starts without health")
            continue
        }
        let startsURL = payload.appendingPathComponent(".starts")
        var starts = 0
        if files.fileExists(atPath: startsURL.path) {
            // An unreadable count is treated as exhausted rather than as zero.
            starts = (try? String(contentsOf: startsURL, encoding: .utf8))
                .flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? servicePayloadStartLimit
        }
        do {
            if starts >= servicePayloadStartLimit {
                try Data().write(to: rejected)
                log("Rejecting service payload \(payload.path): \(starts) starts without health")
                continue
            }
            try Data("\(starts + 1)\n".utf8).write(to: startsURL, options: .atomic)
        } catch {
            log("Ignoring service payload \(payload.path): could not record its start: \(error)")
            continue
        }
        log("Starting service payload \(payload.path) (build \(manifest.build), start \(starts + 1) of \(servicePayloadStartLimit) before health)")
        return payload
    }
    return nil
}
