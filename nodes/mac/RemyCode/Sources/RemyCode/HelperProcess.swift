import Foundation

enum HelperFailure: String, Error, Equatable {
    case transport, protocolError, timeout
}

/// The JSONL link to the Code server helper: lines out, lines in, and a
/// confirmed end. Tests replace the process with an in-memory link.
protocol HelperChannel: AnyObject, Sendable {
    var lines: AsyncThrowingStream<Data, Error> { get }
    func send(_ line: Data) throws
    /// Waits for the helper to exit by itself.
    func exited(within limit: Duration) async -> Bool
    /// Closes its input, then escalates through TERM and KILL for its process
    /// group; true only once the process and its group are gone.
    func terminate() async -> Bool
    /// The exit status once it has exited, when known.
    var status: Int32? { get }
}

extension HelperChannel {
    var status: Int32? { nil }
}

/// The helper as a child process in its own process group. Stdout carries
/// protocol lines of at most 1 MiB; stderr is discarded here.
final class HelperProcess: HelperChannel, @unchecked Sendable {
    static let lineLimit = 1 << 20

    private let process = Process()
    private let output = Pipe()
    private let input: FileHandle
    private let group: Int32?
    let lines: AsyncThrowingStream<Data, Error>

    init(executable: URL, arguments: [String], environment: [String: String], directory: URL) throws {
        var sockets = [Int32](repeating: -1, count: 2)
        #if os(Linux)
        let stream = Int32(SOCK_STREAM.rawValue)
        #else
        let stream = SOCK_STREAM
        #endif
        guard socketpair(AF_UNIX, stream, 0, &sockets) == 0 else { throw HelperFailure.transport }
        input = FileHandle(fileDescriptor: sockets[0], closeOnDealloc: true)
        let child = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
        defer { try? child.close() }
        #if os(macOS)
        var enabled: Int32 = 1
        guard setsockopt(sockets[0], SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0
        else { throw HelperFailure.transport }
        #endif
        let reading = output.fileHandleForReading.fileDescriptor
        for fd in [sockets[0], reading] {
            guard fcntl(fd, F_SETFD, FD_CLOEXEC) != -1, fcntl(fd, F_SETFL, O_NONBLOCK) != -1
            else { throw HelperFailure.transport }
        }
        process.standardInput = child
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.executableURL = executable
        process.currentDirectoryURL = directory
        process.environment = environment
        process.arguments = arguments
        let (lines, sink) = AsyncThrowingStream<Data, Error>.makeStream()
        self.lines = lines
        try process.run()
        let pid = process.processIdentifier
        group = pid > 1 && getpgid(pid) == pid ? pid : nil
        let handle = output.fileHandleForReading
        Thread.detachNewThread { [process] in
            Self.read(handle, process: process, into: sink)
        }
    }

    private static func read(_ handle: FileHandle, process: Process, into sink: AsyncThrowingStream<Data, Error>.Continuation) {
        var buffer = Data()
        var bytes = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            let count = Foundation.read(handle.fileDescriptor, &bytes, bytes.count)
            if count < 0 && (errno == EAGAIN || errno == EINTR) {
                var ready = pollfd(fd: handle.fileDescriptor, events: Int16(POLLIN), revents: 0)
                _ = poll(&ready, 1, -1)
                continue
            }
            guard count > 0 else {
                if count < 0 { sink.finish(throwing: HelperFailure.transport) } else { sink.finish() }
                return
            }
            var start = 0
            for i in 0..<count where bytes[i] == 10 {
                buffer.append(contentsOf: bytes[start..<i])
                guard buffer.count <= lineLimit else { return sink.finish(throwing: HelperFailure.protocolError) }
                sink.yield(buffer)
                buffer.removeAll(keepingCapacity: true)
                start = i + 1
            }
            buffer.append(contentsOf: bytes[start..<count])
            guard buffer.count <= lineLimit else { return sink.finish(throwing: HelperFailure.protocolError) }
        }
    }

    var isolated: Bool { group != nil }
    var status: Int32? { process.isRunning ? nil : process.terminationStatus }

    private var gone: Bool {
        guard !process.isRunning else { return false }
        guard let group else { return true }
        return kill(-group, 0) == -1 && errno == ESRCH
    }

    func send(_ line: Data) throws {
        var data = line
        data.append(10)
        #if os(Linux)
        let flags = Int32(MSG_NOSIGNAL)
        #else
        let flags: Int32 = 0
        #endif
        let deadline = ContinuousClock.now + .seconds(5)
        try data.withUnsafeBytes { bytes in
            guard !bytes.isEmpty else { return }
            guard let base = bytes.baseAddress else { throw HelperFailure.transport }
            var start = 0
            while start < bytes.count {
                let sent = Foundation.send(input.fileDescriptor, base + start, bytes.count - start, flags)
                if sent > 0 {
                    start += sent
                } else {
                    guard sent < 0, errno == EAGAIN || errno == EINTR, ContinuousClock.now < deadline
                    else { throw HelperFailure.transport }
                    var ready = pollfd(fd: input.fileDescriptor, events: Int16(POLLOUT), revents: 0)
                    _ = poll(&ready, 1, 100)
                }
            }
        }
    }

    func exited(within limit: Duration) async -> Bool {
        let deadline = ContinuousClock.now + limit
        while !gone, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
        return gone
    }

    func terminate() async -> Bool {
        try? input.close()
        for signal in [0, SIGTERM, SIGKILL] {
            if signal != 0, !gone {
                if let group { _ = kill(-group, signal) } else if process.isRunning { _ = kill(process.processIdentifier, signal) }
            }
            if await exited(within: .milliseconds(500)) { return true }
        }
        return gone
    }
}
