import AppKit
import Foundation

let logURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/ChatGPTHooks/launcher.log")

struct RunnerJob {
    let process: Process
    let output: FileHandle
}

func makeJob(checkOnly: Bool) throws -> RunnerJob {
    let manager = FileManager.default
    try manager.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true,
                                attributes: [.posixPermissions: 0o700])
    if !manager.fileExists(atPath: logURL.path) {
        guard manager.createFile(atPath: logURL.path, contents: nil,
                                 attributes: [.posixPermissions: 0o600]) else {
            throw NSError(domain: "ChatGPTHooks", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "无法创建日志文件：\(logURL.path)"])
        }
    }
    let output = try FileHandle(forWritingTo: logURL)
    output.seekToEndOfFile()
    output.write(Data("\n=== ChatGPTHooks \(ISO8601DateFormatter().string(from: Date())) mode=\(checkOnly ? "check" : "launch") ===\n".utf8))
    let process = Process()
    let candidates = [
        "/Applications/ChatGPT.app/Contents/Resources/node",
        "/usr/local/bin/node",
        "/opt/homebrew/bin/node",
    ]
    guard let node = candidates.first(where: { manager.isExecutableFile(atPath: $0) }) else {
        throw NSError(domain: "ChatGPTHooks", code: 2,
                      userInfo: [NSLocalizedDescriptionKey: "未找到 Node.js，请安装 Node.js 24 后重试"])
    }
    process.executableURL = URL(fileURLWithPath: node)
    process.arguments = [Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/core/launcher.mjs").path]
        + (checkOnly ? ["--check"] : [])
    // 后台进程只连接日志文件，不连接终端；调试窗口的关闭与它的生命周期无关。
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = output
    return RunnerJob(process: process, output: output)
}

func start(_ job: RunnerJob) throws {
    do { try job.process.run() }
    catch { job.output.closeFile(); throw error }
}

final class LauncherDelegate: NSObject, NSApplicationDelegate {
    private var job: RunnerJob?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let chatGPT = "/Applications/ChatGPT.app"
        if FileManager.default.fileExists(atPath: chatGPT) {
            NSApp.applicationIconImage = NSWorkspace.shared.icon(forFile: chatGPT)
        }
        do {
            let next = try makeJob(checkOnly: false)
            job = next
            next.process.terminationHandler = { [weak self] process in
                let status = process.terminationStatus
                DispatchQueue.main.async {
                    next.output.write(Data("=== 后台启动器已结束，状态 \(status) ===\n".utf8))
                    next.output.closeFile()
                    if status != 0 {
                        self?.showFailure("后台启动器退出，状态 \(status)。\n\n请查看日志末尾的“启动器失败”信息。若 ChatGPT 已在运行，请保存工作并按 ⌘Q 退出后重试。")
                    }
                    NSApp.terminate(nil)
                }
            }
            try start(next)
        } catch {
            showFailure(error.localizedDescription)
            NSApp.terminate(nil)
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // 重复双击只激活已运行的原版，不创建第二个钩子会话。
        NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex")
            .first?.activate(options: [])
        return false
    }

    private func showFailure(_ message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "ChatGPTHooks 启动失败"
        alert.informativeText = "\(message)\n\n日志：\(logURL.path)"
        alert.alertStyle = .warning
        alert.addButton(withTitle: "查看日志")
        alert.addButton(withTitle: "关闭")
        if alert.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.open(logURL) }
    }
}

// 通过同一后台通道检查打包和运行环境，不启动或连接 ChatGPT。
if CommandLine.arguments.dropFirst() == ["--check"] {
    do {
        let job = try makeJob(checkOnly: true)
        try start(job)
        job.process.waitUntilExit()
        let status = job.process.terminationStatus
        job.output.write(Data("=== 原生包装检查结束，状态 \(status) ===\n".utf8))
        job.output.closeFile()
        exit(status)
    } catch {
        FileHandle.standardError.write(Data("包装检查失败：\(error.localizedDescription)\n".utf8))
        exit(1)
    }
}

let application = NSApplication.shared
let delegate = LauncherDelegate()
application.delegate = delegate
application.run()
