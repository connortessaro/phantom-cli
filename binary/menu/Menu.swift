import AppKit

final class Monitor: NSObject, NSMenuDelegate {
    let activity: Activity
    private let executableName: String?
    let menu = NSMenu()
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private var timer: Timer?
    private var problem: String?
    private var sign = ""
    private var openRows: [String: (Session?) -> Void] = [:]
    private var summary: NSMenuItem?
    private var pauseButton: NSMenuItem?
    private var powerButton: NSMenuItem?

    init(activity: Activity, executableName: String? = nil) {
        self.activity = activity
        self.executableName = executableName
        super.init()
        menu.delegate = self
        item.menu = menu
        refresh()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func refresh() {
        if let executableName, !activity.monitorIsCurrent(executableName) {
            NSApp.terminate(nil)
            return
        }
        let now = Date()
        let sessions = activity.sessions(now: now.timeIntervalSince1970 * 1000)
        let mode = activity.mode
        pauseButton?.title = mode == .paused ? "Resume routing" : "Pause routing"
        pauseButton?.isHidden = mode == .off
        powerButton?.title = mode == .off ? "Turn PHANTOM on" : "Turn PHANTOM off"
        if let summary { info(summary, text: counts(sessions), heading: true) }
        for (id, update) in openRows { update(sessions.first { $0.id == id }) }
        let routing = sessions.contains { $0.pending > 0 && !$0.disconnected }
        let failed = sessions.contains { $0.disconnected || ($0.last != nil && $0.last?.outcome != "ok") }
        let observed = sessions.contains { $0.completed + $0.failed > 0 }
        let state = mode == .off ? "Off" : mode == .paused ? "Paused" : routing ? "Routing" : failed ? "Check connection" : sessions.isEmpty ? "On" : observed ? "Ready" : "Waiting"
        guard state != sign else { return }
        sign = state
        let symbols = ["Routing": "arrow.triangle.branch", "Paused": "pause.circle", "Off": "power", "Check connection": "exclamationmark.triangle", "On": "circle", "Waiting": "circle.dotted", "Ready": "checkmark.circle"]
        item.button?.image = NSImage(systemSymbolName: symbols[state]!, accessibilityDescription: state)
        item.button?.imagePosition = .imageLeading
        item.button?.title = " PHANTOM · " + state
        item.button?.toolTip = "PHANTOM · " + state
        item.button?.setAccessibilityLabel("PHANTOM · " + state)
    }

    private func row(_ text: String, heading: Bool = false, action: Selector? = nil, key: String = "") -> NSMenuItem {
        let entry = NSMenuItem(title: text, action: action, keyEquivalent: key)
        entry.target = self
        if action == nil { info(entry, text: text, heading: heading) }
        menu.addItem(entry)
        return entry
    }

    private func info(_ entry: NSMenuItem, text: String, heading: Bool = false) {
        if let label = entry.view?.subviews.first as? NSTextField {
            entry.title = text
            label.stringValue = text
            label.toolTip = text
            return
        }
        let line = NSView(frame: NSRect(x: 0, y: 0, width: 326, height: heading ? 26 : 21))
        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: heading ? 13 : 12, weight: heading ? .semibold : .regular)
        label.textColor = heading ? .labelColor : NSColor.labelColor.withAlphaComponent(0.8)
        label.lineBreakMode = .byTruncatingMiddle
        label.toolTip = text
        label.frame = NSRect(x: 14, y: heading ? 4 : 2, width: 298, height: 17)
        line.addSubview(label)
        entry.view = line
    }

    private func counts(_ sessions: [Session]) -> String {
        let total = sessions.reduce(0) { $0 + $1.completed }
        let failures = sessions.reduce(0) { $0 + $1.failed }
        return "PHANTOM  ·  \(total) completed  ·  \(failures) failed"
    }

    func menuDidClose(_ menu: NSMenu) {
        openRows.removeAll()
        summary = nil
        pauseButton = nil
        powerButton = nil
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        openRows.removeAll()
        menu.removeAllItems()
        let now = Date().timeIntervalSince1970 * 1000
        let sessions = activity.sessions(now: now)
        let mode = activity.mode
        summary = row(counts(sessions), heading: true)
        if let problem { _ = row(problem) }
        if sessions.isEmpty { _ = row("No routed sessions") }
        for session in sessions {
            menu.addItem(.separator())
            _ = row(session.title, heading: true)
            let detail = row(session.detail(mode: mode, now: now))
            let explanation = row("")
            let budget = session.frontierLimit == nil ? nil : row("")
            let update: (Session?) -> Void = { [weak self] current in
                guard let self else { return }
                guard let current else {
                    self.info(detail, text: "Session ended")
                    explanation.isHidden = true
                    budget?.isHidden = true
                    return
                }
                let timestamp = Date().timeIntervalSince1970 * 1000
                self.info(detail, text: current.detail(mode: self.activity.mode, now: timestamp))
                explanation.isHidden = current.last == nil || current.pending > 0 || current.disconnected || self.activity.mode != .on
                if let last = current.last {
                    self.info(explanation, text: "\(last.tier) on \(last.account)  ·  \(last.reason)")
                }
                if let limit = current.frontierLimit, let budget {
                    self.info(budget, text: "Frontier attempts  ·  \(current.frontierAttempts) of \(limit)")
                }
            }
            openRows[session.id] = update
            update(session)
        }
        menu.addItem(.separator())
        pauseButton = row(mode == .paused ? "Resume routing" : "Pause routing", action: #selector(togglePause))
        pauseButton?.isHidden = mode == .off
        powerButton = row(mode == .off ? "Turn PHANTOM on" : "Turn PHANTOM off", action: #selector(togglePower))
        _ = row("Quit monitor", action: #selector(quit), key: "q")
    }

    @objc private func togglePause(_ sender: NSMenuItem) {
        change { try activity.setPaused(sender.title == "Pause routing") }
    }

    @objc private func togglePower(_ sender: NSMenuItem) {
        change {
            if sender.title == "Turn PHANTOM on" { try activity.turnOn() }
            else { try activity.turnOff() }
        }
    }

    private func change(_ action: () throws -> Void) {
        do {
            try action()
            problem = nil
        } catch {
            problem = "Couldn’t change routing. Check folder permissions."
        }
        refresh()
    }

    @objc private func quit() { NSApp.terminate(nil) }
}
