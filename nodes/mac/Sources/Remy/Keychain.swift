import Foundation

/// Remy's own secrets in the login Keychain, under its own service. Apple's
/// `security` tool creates and reads them, so their partition is
/// `apple-tool:` and their access list is any app: a rebuilt Remy (new
/// cdhash) never raises a Keychain prompt. Revert to SecItem calls once Remy
/// is signed with a Developer ID Team ID, whose partition survives rebuilds.
enum Keychain {
    static let service = "com.karanvirkang.remy.node"
    private static let tool = URL(fileURLWithPath: "/usr/bin/security")

    static func read(_ account: String) -> String? {
        guard let (status, out) = run(["find-generic-password", "-s", service, "-a", account, "-w"]), status == 0 else { return nil }
        let value = String(decoding: out, as: UTF8.self).trimmingCharacters(in: .newlines)
        return value.isEmpty ? nil : value
    }

    /// The value goes in on stdin through `security -i`, never on a command line.
    @discardableResult
    static func write(_ account: String, _ value: String) -> Bool {
        guard !value.isEmpty, value.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_.~+/=".contains($0)) }) else { return false }
        _ = run(["-i"], stdin: "add-generic-password -U -A -s \(service) -a \(account) -w \"\(value)\"\n")
        return read(account) == value
    }

    private static func run(_ arguments: [String], stdin: String? = nil) -> (Int32, Data)? {
        let process = Process()
        process.executableURL = tool
        process.arguments = arguments
        let output = Pipe(), input = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = stdin == nil ? FileHandle.nullDevice : input
        do { try process.run() } catch { return nil }
        if let stdin {
            input.fileHandleForWriting.write(Data(stdin.utf8))
            try? input.fileHandleForWriting.close()
        }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, data)
    }
}
