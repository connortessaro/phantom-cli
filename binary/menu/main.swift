import AppKit

guard CommandLine.arguments.count == 3 else { exit(1) }
umask(0o077)
let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let activity = Activity(directory: directory)
let name = URL(fileURLWithPath: CommandLine.arguments[0]).lastPathComponent
let attempts = CommandLine.arguments[2] == "replace" ? 30 : 1
let descriptor = open(directory.appendingPathComponent("monitor.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
guard descriptor >= 0 else { exit(1) }
var acquired = false
for _ in 0..<attempts {
    if !activity.monitorIsCurrent(name) { exit(0) }
    if flock(descriptor, LOCK_EX | LOCK_NB) == 0 {
        acquired = true
        break
    }
    if errno != EWOULDBLOCK { exit(1) }
    if attempts > 1 { usleep(100_000) }
}
guard acquired else { exit(attempts > 1 ? 1 : 0) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let monitor = Monitor(activity: activity, executableName: name)
app.run()
