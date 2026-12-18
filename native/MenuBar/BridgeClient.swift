import Foundation
import Darwin

struct BridgeConfiguration: Decodable { let socketPath: String; let token: String }
struct BridgeFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct BridgeClient {
    let configurationPath: String
    // A card click can restore the lightweight local agent after the desktop
    // or machine restarts. This launches no web server and sends no chat input.
    func ensureRunning(workspace: String) throws {
        if (try? request("health")) != nil { return }
        let home = NSHomeDirectory()
        let candidates = [
            workspace,
            home + "/workspace/xlb-ai-kit/workbench",
            home + "/workspace/iteration-workbench",
        ]
        var resolvedWorkspace: String? = nil
        var resolvedLauncher: URL? = nil
        for dir in candidates where !dir.isEmpty {
            let candidate = URL(fileURLWithPath: dir).appendingPathComponent("scripts/start-menubar-agent.sh")
            if FileManager.default.fileExists(atPath: candidate.path) {
                resolvedWorkspace = dir
                resolvedLauncher = candidate
                break
            }
        }
        guard let targetWorkspace = resolvedWorkspace, let launcher = resolvedLauncher else {
            throw BridgeFailure(message: "找不到工作台连接脚本（\(workspace)/scripts/start-menubar-agent.sh），请到工作台目录执行 zsh scripts/build-menubar.sh 重新绑定。")
        }
        let process = Process(); process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = [launcher.path]; process.currentDirectoryURL = URL(fileURLWithPath: targetWorkspace)
        process.standardInput = FileHandle.nullDevice; process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
        try process.run()
        let deadline = Date().addingTimeInterval(8)
        repeat {
            Thread.sleep(forTimeInterval: 0.25)
            if (try? request("health")) != nil { return }
        } while Date() < deadline
        throw BridgeFailure(message: "连接启动失败，请在更多操作中恢复执行连接。")
    }
    // Blocking IO stays on the caller's background queue, never the UI thread.
    func request(_ action: String, fields: [String: Any] = [:]) throws -> Data {
        guard let data = FileManager.default.contents(atPath: configurationPath),
              let configuration = try? JSONDecoder().decode(BridgeConfiguration.self, from: data) else {
            throw BridgeFailure(message: "客户端连接未就绪，可先打开原会话。")
        }
        var info = stat()
        guard lstat(configuration.socketPath, &info) == 0,
              info.st_uid == getuid(), (info.st_mode & S_IFMT) == S_IFSOCK else {
            throw BridgeFailure(message: "客户端连接未就绪，可先打开原会话。")
        }
        let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw BridgeFailure(message: "无法建立本地连接。") }
        defer { Darwin.close(descriptor) }
        var timeout = timeval(tv_sec: ["continue", "checkClient", "createDraft", "analyzeReleasePrep", "dispatchNodeToQoder", "deployQingzhouTest", "syncQingzhouMcp", "addQingzhouCodeTask", "prepareQingzhouBranch", "importFeishuRequirement", "checkUpdate", "runSelfUpdate"].contains(action) ? 60 : (["snapshot", "preflight", "scanCleanup", "runCleanup", "setQingzhouLane", "savePrdReview", "syncPrdComments", "addPrdComment", "replyPrdComment", "resolvePrdComment", "notifyPrdPm", "openQoderSession", "readLocalDoc", "checkMcpHealth", "queryQingzhouDeployStatus"].contains(action) ? 25 : 5), tv_usec: 0)
        setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var noSignal: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let path = Array(configuration.socketPath.utf8CString)
        guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw BridgeFailure(message: "本地连接路径过长。") }
        withUnsafeMutableBytes(of: &address.sun_path) { target in
            target.initializeMemory(as: CChar.self, repeating: 0)
            path.withUnsafeBytes { source in target.copyBytes(from: source) }
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let connected = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard connected == 0 else { throw BridgeFailure(message: "客户端连接未就绪，可先打开原会话。") }
        var input = fields
        input["action"] = action; input["token"] = configuration.token
        var payload = try JSONSerialization.data(withJSONObject: input)
        payload.append(10)
        try payload.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let count = Darwin.send(descriptor, bytes.baseAddress!.advanced(by: sent), bytes.count - sent, 0)
                guard count > 0 else { throw BridgeFailure(message: "发送未完成，请打开原会话核对后再操作。") }
                sent += count
            }
        }
        var response = Data()
        var buffer = [UInt8](repeating: 0, count: 8192)
        while !response.contains(10) {
            let count = Darwin.recv(descriptor, &buffer, buffer.count, 0)
            guard count > 0 else { throw BridgeFailure(message: "连接中断或响应超时；如已点继续，请先到原会话核对。") }
            response.append(contentsOf: buffer.prefix(count))
            guard response.count <= 12 * 1024 * 1024 else { throw BridgeFailure(message: "返回内容过大，请稍后重试。") }
        }
        guard let envelope = try JSONSerialization.jsonObject(with: response) as? [String: Any], envelope["ok"] as? Bool == true else {
            let envelope = (try? JSONSerialization.jsonObject(with: response)) as? [String: Any]
            throw BridgeFailure(message: envelope?["error"] as? String ?? "客户端连接暂不可用。")
        }
        guard let result = envelope["result"] else { throw BridgeFailure(message: "没有收到可核对的结果。") }
        return try JSONSerialization.data(withJSONObject: result)
    }
}
