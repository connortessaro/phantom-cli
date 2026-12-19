import Foundation

struct LastRequest: Decodable {
    let at: Double
    let outcome: String
    let model: String
    let account: String
    let tier: String
    let reason: String
}

struct Session: Decodable {
    let id: String
    let pid: Int32
    let agent: String
    let version: String?
    let project: String
    let updated: Double
    let pending: Int
    let completed: Int
    let failed: Int
    let frontierLimit: Int?
    let frontierAttempts: Int
    let last: LastRequest?
    let disconnected: Bool

    var title: String {
        let names = ["codex": "Codex", "claude": "Claude Code", "pi": "pi", "opencode": "OpenCode"]
        return "\(names[agent] ?? agent)  ·  \(project)  ·  \(id.prefix(6))"
    }

    func detail(mode: RoutingMode, now: Double) -> String {
        if disconnected { return "Disconnected · Relaunch the agent" }
        if pending > 0 {
            let verb = mode == .on ? "Routing" : "Finishing"
            return "\(verb) \(pending) \(pending == 1 ? "request" : "requests")"
        }
        if mode == .off { return "Off" }
        if mode == .paused { return "Paused" }
        guard let request = last else { return "Waiting for first request" }
        let seconds = max(0, Int((now - request.at) / 1000))
        let age = seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m"
        let result = request.outcome == "ok" ? "Last routed" : "Request failed"
        return "\(result) \(age) ago  ·  \(request.model)"
    }
}

enum RoutingMode {
    case on, paused, off
}

struct Activity {
    let directory: URL
    private var pauseFile: URL { directory.appendingPathComponent("paused") }
    private var offFile: URL { directory.appendingPathComponent("off") }

    func monitorIsCurrent(_ executableName: String) -> Bool {
        let marker = directory.appendingPathComponent("monitor-current")
        return (try? String(contentsOf: marker, encoding: .utf8)) == executableName
    }

    var mode: RoutingMode {
        if FileManager.default.fileExists(atPath: offFile.path) { return .off }
        return FileManager.default.fileExists(atPath: pauseFile.path) ? .paused : .on
    }

    private func clear(_ file: URL) throws {
        do {
            try FileManager.default.removeItem(at: file)
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
            return
        }
    }

    func setPaused(_ paused: Bool) throws {
        if paused {
            try Data("paused\n".utf8).write(to: pauseFile, options: .atomic)
        } else {
            try clear(pauseFile)
        }
    }

    func turnOn() throws {
        try clear(pauseFile)
        try clear(offFile)
    }

    func turnOff() throws {
        try Data("off\n".utf8).write(to: offFile, options: .atomic)
    }

    func sessions(now: Double) -> [Session] {
        let folder = directory.appendingPathComponent("live")
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        return files.compactMap { file -> Session? in
            guard file.pathExtension == "json", file.lastPathComponent.count == 21,
                  let data = try? Data(contentsOf: file),
                  let session = try? JSONDecoder().decode(Session.self, from: data),
                  session.id + ".json" == file.lastPathComponent,
                  session.updated <= now, now - session.updated < 10000,
                  session.pid > 0, kill(session.pid, 0) == 0 else { return nil }
            return session
        }.sorted { $0.id < $1.id }
    }
}
