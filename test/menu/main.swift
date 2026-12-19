import AppKit

let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
let live = root.appendingPathComponent("live")
try FileManager.default.createDirectory(at: live, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: root) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let activity = Activity(directory: root)
let marker = root.appendingPathComponent("monitor-current")
try Data("monitor-old".utf8).write(to: marker, options: .atomic)
precondition(activity.monitorIsCurrent("monitor-old"))
try Data("monitor-new".utf8).write(to: marker, options: .atomic)
precondition(!activity.monitorIsCurrent("monitor-old"))
precondition(activity.monitorIsCurrent("monitor-new"))
let monitor = Monitor(activity: activity)
let now = Date().timeIntervalSince1970 * 1000
let id = "0123456789abcdef"
let file = live.appendingPathComponent(id + ".json")
func save(_ pending: Int, age: Double = 0) throws {
    let snapshot = """
    {"id":"\(id)","agent":"codex","version":"0.179.0","pid":\(getpid()),"project":"calendar","updated":\(now-age),"pending":\(pending),"completed":3,"frontierAttempts":1,"frontierLimit":3,"failed":0,"disconnected":false,"last":{"account":"mock","model":"DeepSeek Flash","reason":"a routine step","tier":"Standard","at":\(now),"outcome":"ok"}}
    """
    try Data(snapshot.utf8).write(to: file, options: .atomic)
    monitor.refresh()
    monitor.menuNeedsUpdate(monitor.menu)
}
func press(_ name: String) {
    let index = monitor.menu.indexOfItem(withTitle: name)
    precondition(index >= 0)
    monitor.menu.performActionForItem(at: index)
    monitor.menuNeedsUpdate(monitor.menu)
}
try save(1)
precondition(monitor.menu.item(withTitle: "Routing 1 request") != nil)
precondition(monitor.menu.item(withTitle: "Codex  ·  calendar  ·  012345") != nil)
try save(0)
precondition(monitor.menu.items.contains { $0.title.contains("Last routed") && $0.title.contains("DeepSeek Flash") })
precondition(monitor.menu.items.allSatisfy { !$0.title.contains("a routine step") && !$0.title.contains("Frontier attempts") })
press("Pause routing")
precondition(activity.mode == .paused)
precondition(monitor.menu.item(withTitle: "Paused") != nil)
press("Resume routing")
precondition(activity.mode == .on)
press("Pause routing")
press("Turn PHANTOM off")
precondition(activity.mode == .off)
precondition(monitor.menu.item(withTitle: "Off") != nil)
precondition(monitor.menu.item(withTitle: "Pause routing")?.isHidden == true)
try activity.setPaused(false)
precondition(activity.mode == .off)
press("Turn PHANTOM on")
precondition(activity.mode == .on)
try save(1, age: 11000)
precondition(monitor.menu.item(withTitle: "No routed sessions") != nil)
print("Menu passed routing, idle, pause, resume, off, on and expiry checks.")
