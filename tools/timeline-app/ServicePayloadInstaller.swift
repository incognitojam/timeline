import AppKit
import Foundation

// Settings → Install Service Update…, or UpdateController's edge poll when
// updates install automatically: verifies, stages and switches to the
// published service payload (ServicePayloadInstall.swift), then restarts only
// the service and waits for it to report the new build.
@MainActor
final class ServicePayloadInstaller: ObservableObject {
    @Published private(set) var installing = false
    // What an install is doing now, cleared when it ends; then the failure or
    // warning it left, until the next install starts. Success leaves none:
    // Settings' "Service build N, app build M" line already says so.
    @Published private(set) var progress: String?
    @Published private(set) var status: MenuStatus?
    // An unattended install's wait for a job, from the first attempt that finds
    // one running until an attempt ends any other way.
    @Published private var jobWait = ProtectedJobWait()
    var statusLine: MenuStatus? {
        if let progress { return MenuStatus(line: progress) }
        if jobWait.waiting { return MenuStatus(line: "Service update waiting for a job to finish", detail: ProtectedJobWait.message) }
        return status
    }

    private let directory = servicePayloadsDirectory()
    // Migrations run before health answers, and can take minutes on a large
    // database. Counted in probes on the suspending clock, so sleep does not use it up.
    private let healthProbeInterval = 3
    private let healthProbes = 200

    func install(service: ServiceController, updateStaged: @escaping @MainActor () -> Bool) {
        guard !installing else { return }
        installing = true
        status = nil
        Task {
            defer { installing = false; progress = nil }
            do {
                if let outcome = try await run(service: service, published: nil, updateStaged: updateStaged, wanted: { true }) {
                    status = outcome
                }
            } catch let error as ServicePayloadError where error.kind == .upToDate {
                logServicePayloadOutcome("Install Service Update…", error)
                progress = nil
                let alert = NSAlert()
                alert.messageText = "No service update to install"
                alert.informativeText = error.message
                NSApp.activate()
                alert.runModal()
            } catch {
                logServicePayloadOutcome("Install Service Update…", error)
                status = MenuStatus(line: "Service update failed", detail: error.localizedDescription)
                progress = nil
                let alert = NSAlert()
                alert.messageText = "Timeline could not install the service update"
                alert.informativeText = error.localizedDescription
                alert.runModal()
            }
        }
    }

    // Finishes a trial an earlier run left unfinished, before anything newer
    // is installed; UpdateController also calls it at launch, before any
    // manifest is fetched.
    func finishPendingTrial(service: ServiceController) async {
        guard !installing, let appBuild = (Bundle.main.infoDictionary?["CFBundleVersion"] as? String).flatMap({ Int($0) }) else { return }
        installing = true
        defer { installing = false; progress = nil }
        do {
            if let outcome = try await finishPendingTrial(service: service, appBuild: appBuild) { status = outcome }
        } catch let error as ServicePayloadError where error.kind != .failure {
            logServicePayloadOutcome("Finishing a service payload trial", error)
        } catch {
            logServicePayloadOutcome("Finishing a service payload trial", error)
            status = MenuStatus(line: "Service update failed", detail: error.localizedDescription)
        }
    }

    private func finishPendingTrial(service: ServiceController, appBuild: Int) async throws -> MenuStatus? {
        guard !isServiceMaintenanceHoldActive(), let pending = try pendingServicePayloadTrial(in: directory, appBuild: appBuild) else { return nil }
        progress = "Waiting for service build \(pending.build) to report health…"
        // The app quit between switching current and restarting the service,
        // which still answers on its old build. One that does not answer yet
        // is starting, and the launcher will run current.
        if !pending.started, let running = await service.checkHealthAndApply()?.build, running != String(pending.build) {
            try await kickstart("Service build \(pending.build) is installed, but the service could not be restarted onto it")
        }
        return try await awaitHealth(build: pending.build, appBuild: appBuild, service: service, resumed: true)
    }

    enum UnattendedOutcome { case settled, retryLater, waitingForJob }

    // Installs `published`, the manifest just fetched, without asking. The menu
    // shows its progress, failures and wait for a job, never an alert. `wanted`
    // says whether unattended installs are still allowed.
    func installUnattended(service: ServiceController, published: Data, updateStaged: @MainActor () -> Bool,
                           wanted: @MainActor () -> Bool) async -> UnattendedOutcome {
        guard !installing else { return .retryLater }
        installing = true
        defer { installing = false; progress = nil }
        let alreadyWaiting = jobWait.waiting
        do {
            if let outcome = try await run(service: service, published: published, updateStaged: updateStaged, wanted: wanted) {
                status = outcome
            }
            endJobWait()
            return .settled
        } catch let error as ServicePayloadError where error.kind == .waitingForJob {
            // One line per wait, not one a minute.
            if !alreadyWaiting { logServicePayloadOutcome("Automatic service update", error) }
            return .waitingForJob
        } catch let error as ServicePayloadError where error.kind != .failure {
            endJobWait()
            logServicePayloadOutcome("Automatic service update", error)
            return error.kind == .upToDate ? .settled : .retryLater
        } catch {
            endJobWait()
            logServicePayloadOutcome("Automatic service update", error)
            status = MenuStatus(line: "Service update failed", detail: error.localizedDescription)
            return .retryLater
        }
    }

    // Also called when unattended installs stop being wanted.
    func endJobWait() {
        if jobWait.waiting { jobWait = ProtectedJobWait() }
    }

    private func refuseWhileHeld(_ updateStaged: Bool) throws {
        if isServiceMaintenanceHoldActive() {
            throw ServicePayloadError("A service maintenance hold (service.hold) is active.", kind: .waiting)
        }
        if UpdateMaintenance(directory: timelineDataDirectory()).holding {
            throw ServicePayloadError("An app update is holding the service (update.hold). Quit and reopen Timeline.", kind: .waiting)
        }
        if updateStaged {
            throw ServicePayloadError("An app update is staged. Install it first.", kind: .waiting)
        }
    }

    // Runs every check, then installs. Asks first unless `published` was
    // fetched unattended. Returns a warning to leave in the menu, or nil.
    private func run(service: ServiceController, published: Data?, updateStaged: @MainActor () -> Bool,
                     wanted: @MainActor () -> Bool) async throws -> MenuStatus? {
        guard ServiceAgentController.isRunningFromInstalledLocation() else {
            throw ServicePayloadError("Install Timeline in Applications to install service updates.")
        }
        func refuse() throws {
            try refuseWhileHeld(updateStaged())
            guard wanted() else {
                throw ServicePayloadError("Automatic installation was turned off, or an app update began.", kind: .waiting)
            }
        }
        func waitForJob() async throws {
            let unattended = published != nil
            let health = unattended ? await service.healthReply() : nil
            try jobWait.check(unattended: unattended, health: health)
        }
        try refuse()
        let info = Bundle.main.infoDictionary
        let crypto = try ServicePayloadCrypto.cryptoKit(publicKey: servicePayloadPublicKey(info: info))
        guard let appBuild = (info?["CFBundleVersion"] as? String).flatMap({ Int($0) }),
              let resources = Bundle.main.resourceURL else {
            throw ServicePayloadError("This app has no numeric CFBundleVersion.")
        }
        let directory = self.directory

        if let outcome = try await finishPendingTrial(service: service, appBuild: appBuild) { status = outcome }

        let manifest: Data
        if let published {
            manifest = published
        } else {
            progress = "Checking for a service update…"
            let (fetched, response) = try await URLSession.shared.data(for: URLRequest(
                url: servicePayloadReleaseURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                if code == 404 { throw ServicePayloadError("No service update is published.", kind: .upToDate) }
                throw ServicePayloadError("The service update could not be checked (HTTP \(code)).")
            }
            manifest = fetched
        }
        let release = try verifyServicePayloadRelease(
            manifest, crypto: crypto, appBuild: appBuild, activeBuild: try activeServicePayloadBuild(in: directory))

        if published == nil {
            progress = nil
            let confirm = NSAlert()
            confirm.messageText = "Install service build \(release.build)?"
            confirm.informativeText = "Timeline \(release.version), commit \(release.commit.prefix(7)). The service restarts; the app and Remote Access keep running."
            confirm.addButton(withTitle: "Install")
            confirm.addButton(withTitle: "Cancel")
            NSApp.activate()
            guard confirm.runModal() == .alertFirstButtonReturn else { return nil }
        }
        try await waitForJob()
        try refuse()

        status = nil
        progress = "Downloading service build \(release.build)…"
        let archiveURL = servicePayloadReleaseURL.deletingLastPathComponent().appendingPathComponent(release.archive.name)
        let (download, archiveResponse) = try await URLSession.shared.download(for: URLRequest(
            url: archiveURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60))
        let staging = directory.appendingPathComponent(".staging", isDirectory: true)
        let payload = staging.appendingPathComponent("payload", isDirectory: true)
        let launcher = resources.appendingPathComponent("timeline-service/bin/timeline-service")
        progress = "Verifying service build \(release.build)…"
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
            // A job may have started meanwhile. refuse() comes last, with
            // nothing awaited between it and the switch.
            try await waitForJob()
            try refuse()
            try activateServicePayload(payload, build: release.build, in: directory)
            logServicePayloadEvent("Switched to service payload \(release.build), requiring app build \(release.requiresAppBuild), on app build \(appBuild)\(published == nil ? "" : ", unattended")")
        } catch {
            try? FileManager.default.removeItem(at: staging)
            throw error
        }
        try? FileManager.default.removeItem(at: staging)

        progress = "Restarting the service on build \(release.build)…"
        try await kickstart("Service build \(release.build) is installed, but the service could not be restarted onto it")
        return try await awaitHealth(build: release.build, appBuild: appBuild, service: service, resumed: false)
    }

    // Waits for the service to report `build`, then removes older payloads,
    // returning a warning if that fails. Rejects it, and restarts the service
    // on the build before, if it does not.
    private func awaitHealth(build buildNumber: Int, appBuild: Int, service: ServiceController, resumed: Bool) async throws -> MenuStatus? {
        let build = String(buildNumber)
        let rejected = directory.appendingPathComponent(build).appendingPathComponent(".rejected")
        let started = ContinuousClock.now
        for _ in 0..<healthProbes {
            try await Task.sleep(for: .seconds(healthProbeInterval), clock: .suspending)
            if FileManager.default.fileExists(atPath: rejected.path) {
                logServicePayloadEvent("Service payload \(build) was rejected before it reported health")
                throw ServicePayloadError("Service build \(build) did not become healthy in \(servicePayloadStartLimit) starts, so the service went back to the build before it.")
            }
            if isServiceMaintenanceHoldActive() {
                throw ServicePayloadError("Service build \(build) is installed, but a maintenance hold appeared before it reported health. Once the hold is gone, Install Service Update… or the next automatic check finishes waiting for it.", kind: .waiting)
            }
            if await service.checkHealthAndApply()?.build == build {
                let waited = (ContinuousClock.now - started).components.seconds
                logServicePayloadEvent("Service payload \(build) reported health \(waited) s \(resumed ? "into finishing an earlier trial" : "after the restart")")
                do {
                    try pruneServicePayloads(in: directory)
                } catch {
                    logServicePayloadEvent("Removing service payloads older than \(build) failed")
                    return MenuStatus(line: "Removing old service builds failed",
                                                detail: "Service build \(build) is running. Removing older payloads failed: \(error.localizedDescription)")
                }
                return nil
            }
        }
        if isServiceMaintenanceHoldActive() {
            throw ServicePayloadError("Service build \(build) is installed, but a maintenance hold appeared before it reported health. Once the hold is gone, Install Service Update… or the next automatic check finishes waiting for it.", kind: .waiting)
        }
        // Something else, such as an install by hand, may have replaced it meanwhile.
        guard try pendingServicePayloadTrial(in: directory, appBuild: appBuild)?.build == buildNumber else {
            throw ServicePayloadError("Service build \(build) was replaced before it reported health.", kind: .waiting)
        }
        try rejectServicePayload(build: buildNumber, in: directory)
        logServicePayloadEvent("Rejected service payload \(build): no health within \(healthProbes * healthProbeInterval / 60) minutes")
        try await kickstart("Service build \(build) did not report health and was rejected, but the service could not be restarted")
        service.refresh()
        throw ServicePayloadError("Service build \(build) did not report health within \(healthProbes * healthProbeInterval / 60) minutes. It was rejected, and the service is restarting on the build before it.")
    }

    private func logServicePayloadOutcome(_ attempt: String, _ error: Error) {
        logServicePayloadEvent(servicePayloadOutcomeLine(attempt, error))
    }

    private func kickstart(_ failure: String) async throws {
        do {
            try await Task.detached(priority: .utility) { try ServiceController.kickstartLaunchAgent() }.value
        } catch {
            throw ServicePayloadError("\(failure): \(error.localizedDescription)")
        }
    }
}
