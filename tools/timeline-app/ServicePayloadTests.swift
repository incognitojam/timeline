import Foundation

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    .appendingPathComponent("service-payloads-tests", isDirectory: true)
let files = FileManager.default

func check(_ value: Bool, _ message: String) {
    if !value { fatalError(message) }
}

func payload(_ directory: URL, _ name: String, build: Int, requires: Int) throws -> URL {
    let payload = directory.appendingPathComponent(name, isDirectory: true)
    try files.createDirectory(at: payload, withIntermediateDirectories: true)
    try Data(#"{"build": \#(build), "requiresAppBuild": \#(requires)}"#.utf8)
        .write(to: payload.appendingPathComponent("payload.json"))
    return payload
}

func link(_ directory: URL, _ name: String, to target: String) throws {
    try files.createSymbolicLink(atPath: directory.appendingPathComponent(name).path, withDestinationPath: target)
}

func scenario(_ name: String) throws -> URL {
    let directory = root.appendingPathComponent(name, isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}

func select(_ directory: URL, appBuild: Int = 100) -> String? {
    selectServicePayload(in: directory, appBuild: appBuild) { _ in }?.lastPathComponent
}

@main
struct ServicePayloadTests {
    static func main() throws {
        try? files.removeItem(at: root)

        check(select(try scenario("missing")) == nil, "No payload runs the bundle")

        let eligible = try scenario("eligible")
        let current = try payload(eligible, "105", build: 105, requires: 100)
        try link(eligible, "current", to: "105")
        check(select(eligible, appBuild: 105) == nil, "A payload no newer than the app is ignored")
        check(select(eligible, appBuild: 99) == nil, "A payload needing a newer app is ignored")
        check(!files.fileExists(atPath: current.appendingPathComponent(".starts").path), "Ignored payloads are not counted")
        var lines: [String] = []
        _ = selectServicePayload(in: eligible, appBuild: 105) { lines.append($0) }
        check(lines == ["Ignoring service payload 105: not newer than app build 105", "Starting the bundled service, app build 105"],
              "The log names builds, not paths, and records the bundled fallback")
        check(select(eligible) == "105", "A newer compatible payload runs")
        check(select(eligible) == "105", "A second start still runs it")
        // The service reached health: it removes the count.
        try files.removeItem(at: current.appendingPathComponent(".starts"))
        for _ in 1...5 {
            check(select(eligible) == "105", "A payload that keeps reaching health keeps running")
            try files.removeItem(at: current.appendingPathComponent(".starts"))
        }

        let failing = try scenario("failing")
        let bad = try payload(failing, "106", build: 106, requires: 100)
        _ = try payload(failing, "105", build: 105, requires: 100)
        try link(failing, "current", to: "106")
        try link(failing, "previous", to: "105")
        for start in 1...servicePayloadStartLimit {
            check(select(failing) == "106", "Start \(start) still tries the new payload")
        }
        check(select(failing) == "105", "A payload failing three starts falls back to previous")
        check(files.fileExists(atPath: bad.appendingPathComponent(".rejected").path), "The failed payload is recorded as rejected")
        check(select(failing) == "105", "A rejected payload stays rejected")

        let onlyFailing = try scenario("only-failing")
        _ = try payload(onlyFailing, "106", build: 106, requires: 100)
        try link(onlyFailing, "current", to: "106")
        for _ in 1...servicePayloadStartLimit { _ = select(onlyFailing) }
        check(select(onlyFailing) == nil, "With no previous payload, a failing one falls back to the bundle")

        let corrupt = try scenario("corrupt")
        let corruptPayload = try payload(corrupt, "106", build: 106, requires: 100)
        try link(corrupt, "current", to: "106")
        try Data("not a number".utf8).write(to: corruptPayload.appendingPathComponent(".starts"))
        check(select(corrupt) == nil, "An unreadable start count rejects the payload")

        let malformed = try scenario("malformed")
        let malformedPayload = malformed.appendingPathComponent("106", isDirectory: true)
        try files.createDirectory(at: malformedPayload, withIntermediateDirectories: true)
        try Data(#"{"build": "106"}"#.utf8).write(to: malformedPayload.appendingPathComponent("payload.json"))
        try link(malformed, "current", to: "106")
        check(select(malformed) == nil, "A malformed payload.json runs the bundle")

        let plist = root.appendingPathComponent("Info.plist")
        try PropertyListSerialization.data(fromPropertyList: ["CFBundleVersion": "1493"], format: .xml, options: 0).write(to: plist)
        check(try bundleBuild(infoPlist: plist) == 1493, "The app build comes from CFBundleVersion")

        try files.removeItem(at: root)
        print("ServicePayload tests passed")
    }
}
