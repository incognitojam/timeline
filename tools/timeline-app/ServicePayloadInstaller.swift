import AppKit
import Foundation

// Settings → Install Service Update…: verifies, stages and switches to the
// published service payload (ServicePayloadInstall.swift), then restarts only
// the service and waits for it to report the new build.
@MainActor
final class ServicePayloadInstaller: ObservableObject {
    @Published private(set) var installing = false
    @Published private(set) var status: String?

    private let directory = servicePayloadsDirectory()
    // Migrations run before health answers, and can take minutes on a large
    // database. Counted in probes on the suspending clock, so sleep does not use it up.
    private let healthProbeInterval = 3
    private let healthProbes = 200

    func install(service: ServiceController, updateStaged: @escaping @MainActor () -> Bool) {
        guard !installing else { return }
        installing = true
        Task {
            defer { installing = false }
            do {
                status = try await run(service: service, updateStaged: updateStaged)
            } catch {
                status = "Service update failed: \(error.localizedDescription)"
                let alert = NSAlert()
                alert.messageText = "Timeline could not install the service update"
                alert.informativeText = error.localizedDescription
                alert.runModal()
            }
        }
    }

    private func refuseWhileHeld(_ updateStaged: Bool) throws {
        if isServiceMaintenanceHoldActive() {
            throw ServicePayloadError("A service maintenance hold (service.hold) is active.")
        }
        if UpdateMaintenance(directory: timelineDataDirectory()).holding {
            throw ServicePayloadError("An app update is holding the service (update.hold). Quit and reopen Timeline.")
        }
        if updateStaged {
            throw ServicePayloadError("An app update is staged. Install it first.")
        }
    }

    // Returns a warning to leave in the menu, or nil on success or cancel: on
    // success, Settings' "Service build N, app build M" line already says so.
    private func run(service: ServiceController, updateStaged: @MainActor () -> Bool) async throws -> String? {
        guard ServiceAgentController.isRunningFromInstalledLocation() else {
            throw ServicePayloadError("Install Timeline in Applications to install service updates.")
        }
        try refuseWhileHeld(updateStaged())
        let info = Bundle.main.infoDictionary
        let crypto = try ServicePayloadCrypto.cryptoKit(publicKey: servicePayloadPublicKey(info: info))
        guard let appBuild = (info?["CFBundleVersion"] as? String).flatMap({ Int($0) }),
              let resources = Bundle.main.resourceURL else {
            throw ServicePayloadError("This app has no numeric CFBundleVersion.")
        }
        let directory = self.directory

        status = "Checking for a service update…"
        let (published, response) = try await URLSession.shared.data(for: URLRequest(
            url: servicePayloadReleaseURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw ServicePayloadError("No service update is published (HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)).")
        }
        let release = try verifyServicePayloadRelease(
            published, crypto: crypto, appBuild: appBuild, activeBuild: try activeServicePayloadBuild(in: directory))

        status = nil
        let confirm = NSAlert()
        confirm.messageText = "Install service build \(release.build)?"
        confirm.informativeText = "Timeline \(release.version), commit \(release.commit.prefix(7)). The service restarts; the app and Remote Access keep running."
        confirm.addButton(withTitle: "Install")
        confirm.addButton(withTitle: "Cancel")
        NSApp.activate()
        guard confirm.runModal() == .alertFirstButtonReturn else { return nil }
        try refuseWhileHeld(updateStaged())

        status = "Downloading service build \(release.build)…"
        let archiveURL = servicePayloadReleaseURL.deletingLastPathComponent().appendingPathComponent(release.archive.name)
        let (download, archiveResponse) = try await URLSession.shared.download(for: URLRequest(
            url: archiveURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60))
        let staging = directory.appendingPathComponent(".staging", isDirectory: true)
        let payload = staging.appendingPathComponent("payload", isDirectory: true)
        let launcher = resources.appendingPathComponent("timeline-service/bin/timeline-service")
        status = "Verifying service build \(release.build)…"
        do {
            guard (archiveResponse as? HTTPURLResponse)?.statusCode == 200 else {
                try? FileManager.default.removeItem(at: download)
                throw ServicePayloadError("The service update archive could not be downloaded.")
            }
            try await Task.detached(priority: .utility) {
                let files = FileManager.default
                try files.createDirectory(at: directory, withIntermediateDirectories: true)
                if (try? files.attributesOfItem(atPath: staging.path)) != nil { try files.removeItem(at: staging) }
                try files.createDirectory(at: staging, withIntermediateDirectories: false)
                let archive = staging.appendingPathComponent("payload.tar.gz")
                try files.moveItem(at: download, to: archive)
                try verifyServicePayloadArchive(Data(contentsOf: archive), release: release, crypto: crypto)
                try extractServicePayload(archive, release: release, into: payload, crypto: crypto)
                // Check 7: the new JavaScript must at least load and accept the configuration.
                guard let check = runCommand(launcher.path, ["--check-config"],
                                             environmentOverrides: ["TIMELINE_SERVICE_PAYLOAD": payload.path], timeout: 60) else {
                    throw ServicePayloadError("The new service's configuration check did not finish.")
                }
                guard check.succeeded else {
                    let reason = check.output.split(separator: "\n").last.map(String.init) ?? "exit \(check.terminationStatus)"
                    throw ServicePayloadError("The new service failed its configuration check: \(reason)")
                }
            }.value
            try refuseWhileHeld(updateStaged())
            try activateServicePayload(payload, build: release.build, in: directory)
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw error
        }
        try? FileManager.default.removeItem(at: staging)

        status = "Restarting the service on build \(release.build)…"
        let build = String(release.build)
        try await kickstart("Service build \(build) is installed, but the service could not be restarted onto it")
        let rejected = directory.appendingPathComponent(build).appendingPathComponent(".rejected")
        for _ in 0..<healthProbes {
            try await Task.sleep(for: .seconds(healthProbeInterval), clock: .suspending)
            if FileManager.default.fileExists(atPath: rejected.path) {
                throw ServicePayloadError("Service build \(build) did not become healthy in \(servicePayloadStartLimit) starts, so the service went back to the build before it.")
            }
            if isServiceMaintenanceHoldActive() {
                throw ServicePayloadError("A maintenance hold appeared before service build \(build) reported health. It stays installed.")
            }
            if await service.checkHealthAndApply()?.build == build {
                do {
                    try pruneServicePayloads(in: directory)
                } catch {
                    return "Service build \(build) is running. Removing older payloads failed: \(error.localizedDescription)"
                }
                return nil
            }
        }
        if isServiceMaintenanceHoldActive() {
            throw ServicePayloadError("A maintenance hold appeared before service build \(build) reported health. It stays installed.")
        }
        try rejectServicePayload(build: release.build, in: directory)
        try await kickstart("Service build \(build) did not report health and was rejected, but the service could not be restarted")
        service.refresh()
        throw ServicePayloadError("Service build \(build) did not report health within \(healthProbes * healthProbeInterval / 60) minutes. It was rejected, and the service is restarting on the build before it.")
    }

    private func kickstart(_ failure: String) async throws {
        do {
            try await Task.detached(priority: .utility) { try ServiceController.kickstartLaunchAgent() }.value
        } catch {
            throw ServicePayloadError("\(failure): \(error.localizedDescription)")
        }
    }
}
