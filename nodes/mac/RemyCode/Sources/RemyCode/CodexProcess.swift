import Foundation

enum CodexFailure: Error {
    case transport, incompatible
}

final class CodexProcess {
    private let process = Process()
    private let output = Pipe()
    private let input: FileHandle
    private let group: Int32?

    init(executable: URL, home: URL, token: String? = nil) throws {
        var sockets = [Int32](repeating: -1, count: 2)
        #if os(Linux)
        let stream = Int32(SOCK_STREAM.rawValue)
        #else
        let stream = SOCK_STREAM
        #endif
        guard socketpair(AF_UNIX, stream, 0, &sockets) == 0 else { throw CodexFailure.transport }
        input = FileHandle(fileDescriptor: sockets[0], closeOnDealloc: true)
        let child = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
        defer { try? child.close() }
        #if os(macOS)
        var enabled: Int32 = 1
        guard setsockopt(sockets[0], SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0
        else { throw CodexFailure.transport }
        #endif
        for fd in [sockets[0], output.fileHandleForReading.fileDescriptor] {
            guard fcntl(fd, F_SETFD, FD_CLOEXEC) != -1, fcntl(fd, F_SETFL, O_NONBLOCK) != -1
            else { throw CodexFailure.transport }
        }
        process.standardInput = child
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.executableURL = executable
        process.currentDirectoryURL = home
        var environment = ["HOME": home.path, "CODEX_HOME": home.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        environment["ACCESS_TOKEN"] = token
        process.environment = environment
        process.arguments = token == nil ? ["--version"] : Self.arguments
        try process.run()
        let pid = process.processIdentifier
        group = pid > 1 && getpgid(pid) == pid ? pid : nil
    }

    private static let arguments = ["app-server", "--listen", "stdio://"] + [
        #"model_provider="openai_chatgpt_plan""#,
        #"model_providers.openai_chatgpt_plan.name="ChatGPT plan""#,
        #"model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1""#,
        #"model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN""#,
        #"model_providers.openai_chatgpt_plan.wire_api="responses""#,
        "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
        "model_providers.openai_chatgpt_plan.supports_websockets=false",
        "model_providers.openai_chatgpt_plan.request_max_retries=0",
        "model_providers.openai_chatgpt_plan.stream_max_retries=0",
        #"shell_environment_policy.inherit="none""#,
        #"shell_environment_policy.set.PATH="/usr/bin:/bin:/usr/sbin:/sbin""#,
        #"shell_environment_policy.exclude=["ACCESS_TOKEN"]"#,
        "allow_login_shell=false",
        "sandbox_workspace_write.network_access=false",
        "sandbox_workspace_write.exclude_slash_tmp=true",
        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        "mcp_servers={}",
        "features.hooks=false",
        "features.apps=false",
        "features.plugins=false",
        "features.shell_snapshot=false",
        "features.shell_snapshot_v2=false",
        "features.multi_agent=false",
        #"web_search="disabled""#,
        "analytics.enabled=false",
    ].flatMap { ["-c", $0] }

    var isolated: Bool { group != nil }
    var running: Bool { process.isRunning }
    var exitedCleanly: Bool { !running && process.terminationStatus == 0 }
    var exited: Bool {
        guard !running else { return false }
        guard let group else { return true }
        return kill(-group, 0) == -1 && errno == ESRCH
    }

    func signal(_ value: Int32) {
        if let group {
            _ = kill(-group, value)
        } else if running {
            _ = kill(process.processIdentifier, value)
        }
    }

    func close() { try? input.close() }

    func write(_ message: [String: Any]) throws {
        var data = try JSONSerialization.data(withJSONObject: message)
        data.append(10)
        #if os(Linux)
        let flags = Int32(MSG_NOSIGNAL)
        #else
        let flags: Int32 = 0
        #endif
        let sent = data.withUnsafeBytes { send(input.fileDescriptor, $0.baseAddress, $0.count, flags) }
        guard sent == data.count else { throw CodexFailure.transport }
    }

    func nextChunk() throws -> Data? {
        var bytes = [UInt8](repeating: 0, count: 32 * 1024)
        let count = read(output.fileHandleForReading.fileDescriptor, &bytes, bytes.count)
        if count < 0 && (errno == EAGAIN || errno == EINTR) { return nil }
        guard count >= 0 else { throw CodexFailure.transport }
        return Data(bytes.prefix(count))
    }
}
