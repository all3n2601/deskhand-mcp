import Foundation
import Darwin

private var brokerSocketPath: String {
    let candidate = Identity.current.supportDirectory.appendingPathComponent("broker.sock").path
    if candidate.utf8.count <= 100 { return candidate }
    return URL(fileURLWithPath: NSTemporaryDirectory())
        .appendingPathComponent("deskhand-\(getuid())-broker.sock").path
}

private var brokerLockPath: String { brokerSocketPath + ".lock" }

/// How long the broker keeps agent tabs after the last client leaves.
/// `0` is the old behavior: clean up immediately and exit about five seconds later.
/// Anything else is clamped to 60…86400 seconds. The default is 15 minutes.
func brokerSessionLeaseSeconds(_ raw: String?) -> TimeInterval {
    if raw == "0" { return 0 }
    guard let raw, let parsed = Int(raw) else { return 900 }
    return TimeInterval(min(max(parsed, 60), 86_400))
}
private var brokerWorkerSocketPath: String {
    let candidate = Identity.current.supportDirectory.appendingPathComponent("broker-worker.sock").path
    if candidate.utf8.count <= 100 { return candidate }
    return URL(fileURLWithPath: NSTemporaryDirectory())
        .appendingPathComponent("deskhand-\(getuid())-broker-worker.sock").path
}

private func brokerAddress() -> sockaddr_un {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    _ = withUnsafeMutablePointer(to: &address.sun_path) { pointer in
        brokerSocketPath.withCString { source in
            strncpy(UnsafeMutableRawPointer(pointer).assumingMemoryBound(to: CChar.self), source, 103)
        }
    }
    return address
}

private func connectToBroker() -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return -1 }
    enableNoSigPipe(fd)
    var address = brokerAddress()
    let size = socklen_t(MemoryLayout<sockaddr_un>.size)
    let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, size) }
    }
    if connected != 0 { close(fd); return -1 }
    return fd
}

private func unixAddress(_ path: String) -> sockaddr_un {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    _ = withUnsafeMutablePointer(to: &address.sun_path) { pointer in
        path.withCString { source in
            strncpy(UnsafeMutableRawPointer(pointer).assumingMemoryBound(to: CChar.self), source, 103)
        }
    }
    return address
}

enum BrokerWorker {
    static func attach() {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { exit(1) }
        var address = unixAddress(brokerWorkerSocketPath)
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        var connected = false
        for _ in 0..<50 {
            let result = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, size) }
            }
            if result == 0 { connected = true; break }
            usleep(20_000)
        }
        guard connected, dup2(fd, STDIN_FILENO) >= 0, dup2(fd, STDOUT_FILENO) >= 0 else { exit(1) }
        if fd != STDIN_FILENO && fd != STDOUT_FILENO { close(fd) }
    }
}

private func socketLine(_ fd: Int32, buffer: inout Data) -> Data? {
    var byte: UInt8 = 0
    while true {
        let count = Darwin.read(fd, &byte, 1)
        guard count == 1 else { return nil }
        if byte == 0x0A {
            let line = buffer
            buffer.removeAll(keepingCapacity: true)
            return line
        }
        buffer.append(byte)
        if buffer.count > 16 * 1024 * 1024 { return nil }
    }
}

enum BrokerAdapter {
    static func run() -> Never {
        var fd = connectToBroker()
        if fd < 0 {
            launchDaemon()
            for _ in 0..<50 where fd < 0 {
                usleep(100_000)
                fd = connectToBroker()
            }
        }
        guard fd >= 0 else {
            fputs("deskhand: broker did not start\n", stderr)
            exit(1)
        }

        let adapterID = UUID().uuidString.lowercased()
        guard let hello = try? JSONSerialization.data(withJSONObject: [
            "broker": "hello", "clientId": adapterID, "pid": Int(getpid()),
        ]) else { exit(1) }
        var helloLine = hello
        helloLine.append(0x0A)
        guard writeAll(fd, helloLine) else { exit(1) }
        var ackBuffer = Data()
        guard let ack = socketLine(fd, buffer: &ackBuffer),
              let object = try? JSONSerialization.jsonObject(with: ack) as? [String: Any],
              object["broker"] as? String == "ready"
        else {
            fputs("deskhand: broker handshake failed\n", stderr)
            exit(1)
        }

        spawnBlockingThread("broker-adapter.output") {
            var buffer = Data()
            while let line = socketLine(fd, buffer: &buffer) {
                FileHandle.standardOutput.write(line)
                FileHandle.standardOutput.write(Data([0x0A]))
            }
            exit(0)
        }

        while let line = readLine(strippingNewline: true) {
            var data = Data(line.utf8)
            data.append(0x0A)
            if !writeAll(fd, data) { exit(1) }
        }
        _ = Darwin.shutdown(fd, SHUT_WR)
        close(fd)
        exit(0)
    }

    private static func launchDaemon() {
        try? FileManager.default.createDirectory(
            at: Identity.current.supportDirectory,
            withIntermediateDirectories: true)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        process.arguments = ["broker-daemon"]
        process.environment = ProcessInfo.processInfo.environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
    }
}

private struct BrokerPending {
    let clientFD: Int32?
    let originalID: Any?
    var workerGeneration: UInt64?

    init(clientFD: Int32?, originalID: Any?) {
        self.clientFD = clientFD
        self.originalID = originalID
        workerGeneration = nil
    }
}

private func brokerJSONIDKey(_ value: Any?) -> Data? {
    let id = value ?? NSNull()
    guard JSONSerialization.isValidJSONObject([id]) else { return nil }
    return try? JSONSerialization.data(withJSONObject: [id])
}

final class BrokerRuntime {
    private let lock = NSLock()
    private let workerStartLock = NSLock()
    private let workerWriteLock = NSLock()
    private let clientWriteLock = NSLock()
    private var worker: Process?
    private var workerFD: Int32 = -1
    private var workerGeneration: UInt64 = 0
    private var nextID = 0
    private var pending: [Int: BrokerPending] = [:]
    private var clients = Set<Int32>()
    private var clientSessions: [Int32: Set<String>] = [:]
    private var deferredSessions = Set<String>()
    private var idleGeneration: UInt64 = 0
    private let leaseLogLock = NSLock()

    func startWorker() -> Bool {
        // A crashed worker can make several adapters retry at once. Only one
        // thread may replace the worker socket/process; the others reuse it.
        workerStartLock.lock()
        defer { workerStartLock.unlock() }

        lock.lock()
        if worker?.isRunning == true { lock.unlock(); return true }
        lock.unlock()

        unlink(brokerWorkerSocketPath)
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { return false }
        var address = unixAddress(brokerWorkerSocketPath)
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, size) }
        }
        guard bound == 0, listen(listener, 1) == 0 else {
            close(listener)
            return false
        }
        _ = chmod(brokerWorkerSocketPath, 0o600)

        let process = Process()
        process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        process.arguments = ["broker-worker"]
        var environment = ProcessInfo.processInfo.environment
        environment["COMPUTER_USE_BROKER_WORKER"] = "1"
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.standardError
        do { try process.run() } catch {
            close(listener)
            unlink(brokerWorkerSocketPath)
            return false
        }
        let fd = accept(listener, nil, nil)
        close(listener)
        unlink(brokerWorkerSocketPath)
        guard fd >= 0 else { process.terminate(); return false }
        enableNoSigPipe(fd)

        lock.lock()
        workerGeneration &+= 1
        let generation = workerGeneration
        worker = process
        workerFD = fd
        lock.unlock()
        spawnBlockingThread("broker.worker-output") { [weak self] in
            self?.readWorker(fd, generation: generation)
        }
        return true
    }

    func serve(_ fd: Int32) {
        var buffer = Data()
        guard let hello = socketLine(fd, buffer: &buffer),
              let object = try? JSONSerialization.jsonObject(with: hello) as? [String: Any],
              object["broker"] as? String == "hello",
              let adapterID = object["clientId"] as? String, !adapterID.isEmpty
        else { close(fd); return }
        sendToClient(fd, ["broker": "ready", "version": serverVersion])
        lock.lock()
        clients.insert(fd)
        clientSessions[fd] = []
        idleGeneration &+= 1
        lock.unlock()

        while let line = socketLine(fd, buffer: &buffer) {
            forwardClientLine(line, clientFD: fd, adapterID: adapterID)
        }
        disconnect(fd)
    }

    private func forwardClientLine(_ data: Data, clientFD: Int32, adapterID: String) {
        guard var message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            sendToClient(clientFD, [
                "jsonrpc": "2.0", "id": NSNull(),
                "error": ["code": -32700, "message": "Parse error"],
            ])
            return
        }
        // An unmapped cancellation belongs to no request from this adapter.
        // Never forward its caller-supplied id: it could equal another
        // adapter's broker id and cancel that adapter's work.
        guard rewriteCancellation(in: &message, clientFD: clientFD) else { return }
        rewriteSessions(in: &message, clientFD: clientFD, adapterID: adapterID)
        if message["id"] != nil {
            let originalID = message["id"]
            if hasPendingRequest(originalID, clientFD: clientFD) {
                sendToClient(clientFD, [
                    "jsonrpc": "2.0", "id": originalID ?? NSNull(),
                    "error": ["code": -32600, "message": "Invalid Request: request id is already active"],
                ])
                return
            }
            let brokerID = allocateID(BrokerPending(clientFD: clientFD, originalID: originalID))
            message["id"] = brokerID
        }
        guard forwardToWorker(message) else {
            failPendingRequest(
                message["id"] as? Int,
                message: "Deskhand broker could not start or reach its worker")
            return
        }
    }

    private func rewriteCancellation(in message: inout [String: Any], clientFD: Int32) -> Bool {
        guard message["method"] as? String == "notifications/cancelled" else { return true }
        guard
              var params = message["params"] as? [String: Any],
              let requested = params["requestId"],
              let requestedKey = brokerJSONIDKey(requested)
        else { return false }
        lock.lock()
        let brokerID = pending.first { _, route in
            route.clientFD == clientFD && brokerJSONIDKey(route.originalID) == requestedKey
        }?.key
        lock.unlock()
        guard let brokerID else { return false }
        params["requestId"] = brokerID
        message["params"] = params
        return true
    }

    private func hasPendingRequest(_ originalID: Any?, clientFD: Int32) -> Bool {
        let requestedKey = brokerJSONIDKey(originalID)
        lock.lock()
        defer { lock.unlock() }
        return pending.values.contains { route in
            route.clientFD == clientFD && brokerJSONIDKey(route.originalID) == requestedKey
        }
    }

    private func rewriteSessions(in message: inout [String: Any], clientFD: Int32, adapterID: String) {
        guard message["method"] as? String == "tools/call",
              var params = message["params"] as? [String: Any],
              let name = params["name"] as? String,
              var arguments = params["arguments"] as? [String: Any]
        else { return }
        if name.hasPrefix("browser_") {
            let session = scopedSession(adapterID: adapterID, requested: arguments["session_id"] as? String)
            arguments["session_id"] = session
            remember(session, for: clientFD)
        } else if name == "run_steps", var steps = arguments["steps"] as? [[String: Any]] {
            for index in steps.indices {
                guard (steps[index]["tool"] as? String)?.hasPrefix("browser_") == true else { continue }
                var stepArguments = steps[index]["args"] as? [String: Any] ?? [:]
                let session = scopedSession(adapterID: adapterID, requested: stepArguments["session_id"] as? String)
                stepArguments["session_id"] = session
                steps[index]["args"] = stepArguments
                remember(session, for: clientFD)
            }
            arguments["steps"] = steps
        }
        params["arguments"] = arguments
        message["params"] = params
    }

    private func scopedSession(adapterID: String, requested: String?) -> String {
        let raw = requested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "default"
        var hash: UInt64 = 1469598103934665603
        for byte in raw.utf8 { hash = (hash ^ UInt64(byte)) &* 1099511628211 }
        return "\(adapterID.prefix(12)):\(raw.prefix(90)):\(String(hash, radix: 16))"
    }

    private func remember(_ session: String, for fd: Int32) {
        lock.lock()
        clientSessions[fd, default: []].insert(session)
        lock.unlock()
    }

    private func allocateID(_ value: BrokerPending) -> Int {
        lock.lock()
        nextID &+= 1
        let id = nextID
        pending[id] = value
        lock.unlock()
        return id
    }

    @discardableResult
    private func forwardToWorker(_ object: [String: Any]) -> Bool {
        guard startWorker(),
              var data = try? JSONSerialization.data(withJSONObject: object) else { return false }
        data.append(0x0A)
        workerWriteLock.lock()
        defer { workerWriteLock.unlock() }
        lock.lock()
        let fd = workerFD
        let generation = workerGeneration
        if let id = object["id"] as? Int, var route = pending[id] {
            route.workerGeneration = generation
            pending[id] = route
        }
        lock.unlock()
        guard fd >= 0, writeAll(fd, data) else {
            fputs("deskhand broker: worker write failed\n", stderr)
            if fd >= 0 { _ = Darwin.shutdown(fd, SHUT_RDWR) }
            return false
        }
        return true
    }

    private func failPendingRequest(_ id: Int?, message: String) {
        guard let id else { return }
        lock.lock()
        let route = pending.removeValue(forKey: id)
        lock.unlock()
        guard let route, let fd = route.clientFD else { return }
        sendToClient(fd, [
            "jsonrpc": "2.0", "id": route.originalID ?? NSNull(),
            "error": ["code": -32603, "message": message],
        ])
    }

    private func readWorker(_ fd: Int32, generation: UInt64) {
        var buffer = Data()
        while let line = socketLine(fd, buffer: &buffer) { routeWorkerLine(line) }
        lock.lock()
        if workerFD == fd && workerGeneration == generation {
            worker = nil
            workerFD = -1
        }
        // A replacement may already be serving by the time this reader sees
        // EOF. Fail only requests that were actually written to this worker;
        // never strand or reject calls tagged with the new generation.
        let stranded = pending.filter { $0.value.workerGeneration == generation }
        pending = pending.filter { $0.value.workerGeneration != generation }
        lock.unlock()
        close(fd)
        for item in stranded.values {
            guard let fd = item.clientFD else { continue }
            sendToClient(fd, [
                "jsonrpc": "2.0", "id": item.originalID ?? NSNull(),
                "error": ["code": -32603, "message": "Deskhand broker worker stopped"],
            ])
        }
    }

    private func routeWorkerLine(_ data: Data) {
        guard var message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = message["id"] as? Int
        else { return }
        lock.lock()
        let route = pending.removeValue(forKey: id)
        lock.unlock()
        guard let route, let fd = route.clientFD else { return }
        message["id"] = route.originalID ?? NSNull()
        sendToClient(fd, message)
    }

    private func disconnect(_ fd: Int32) {
        lock.lock()
        clients.remove(fd)
        let sessions = clientSessions.removeValue(forKey: fd) ?? []
        let abandonedRequestIDs = pending.compactMap { id, route in
            route.clientFD == fd ? id : nil
        }
        pending = pending.filter { $0.value.clientFD != fd }
        let isIdle = clients.isEmpty
        idleGeneration &+= 1
        let generation = idleGeneration
        lock.unlock()
        // Provider teardown must stop queued/running work in the shared worker,
        // not merely forget where its response belonged. This makes the
        // worker's SessionCoordinator hide indicators and reconcile browser
        // ownership immediately, and prevents an abandoned wait from blocking
        // another adapter on the serial tool queue.
        for requestID in abandonedRequestIDs {
            _ = forwardToWorker([
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": ["requestId": requestID],
            ])
        }
        close(fd)
        let lease = brokerSessionLeaseSeconds(ProcessInfo.processInfo.environment["COMPUTER_USE_SESSION_LEASE_SECS"])
        if lease == 0 {
            for session in sessions { cleanup(session: session) }
            if isIdle {
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 5) { [weak self] in
                    self?.exitIfIdle(generation: generation)
                }
            }
            return
        }
        // Another client is still here, or a later one may arrive. Hold this
        // adapter's sessions until the broker has been idle for the lease.
        lock.lock()
        deferredSessions.formUnion(sessions)
        lock.unlock()
        noteLease("hold", sessions)
        guard isIdle else { return }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + lease) { [weak self] in
            self?.expireLease(generation: generation)
        }
    }

    /// The quiet gap ended with nobody connected. Close agent tabs the way a
    /// disconnect used to, and leave the broker and its worker running.
    private func expireLease(generation: UInt64) {
        lock.lock()
        let idle = clients.isEmpty && idleGeneration == generation
            && !pending.values.contains { $0.clientFD != nil }
        let sessions = idle ? deferredSessions : []
        if idle { deferredSessions.removeAll() }
        lock.unlock()
        guard idle else { return }
        for session in sessions { cleanup(session: session) }
        noteLease("clean", sessions)
    }

    private func cleanup(session: String) {
        let id = allocateID(BrokerPending(clientFD: nil, originalID: nil))
        forwardToWorker([
            "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": [
                "name": "browser_close_all_tabs",
                "arguments": ["session_id": session],
            ],
        ])
    }

    private func noteLease(_ action: String, _ sessions: Set<String>) {
        guard !sessions.isEmpty else { return }
        let path = Identity.current.supportDirectory.appendingPathComponent("broker-lease.log").path
        let text = sessions.sorted().map { "\(action) \($0)\n" }.joined()
        leaseLogLock.lock()
        defer { leaseLogLock.unlock() }
        if !FileManager.default.fileExists(atPath: path) {
            FileManager.default.createFile(atPath: path, contents: nil)
        }
        guard let handle = FileHandle(forWritingAtPath: path) else { return }
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: Data(text.utf8))
    }

    private func sendToClient(_ fd: Int32, _ object: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
        data.append(0x0A)
        clientWriteLock.lock()
        _ = writeAll(fd, data)
        clientWriteLock.unlock()
    }

    private func exitIfIdle(generation: UInt64) {
        lock.lock()
        let shouldExit = clients.isEmpty && idleGeneration == generation
        let process = worker
        lock.unlock()
        guard shouldExit else { return }
        if process?.isRunning == true { process?.terminate() }
        unlink(brokerSocketPath)
        exit(0)
    }
}

enum BrokerDaemon {
    static func run() -> Never {
        try? FileManager.default.createDirectory(
            at: Identity.current.supportDirectory,
            withIntermediateDirectories: true)
        let lockFD = open(brokerLockPath, O_CREAT | O_RDWR, 0o600)
        guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { exit(0) }
        unlink(brokerSocketPath)
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { exit(1) }
        var address = brokerAddress()
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, size) }
        }
        guard bound == 0, listen(listener, SOMAXCONN) == 0 else { exit(1) }
        _ = chmod(brokerSocketPath, 0o600)
        let runtime = BrokerRuntime()
        guard runtime.startWorker() else { exit(1) }
        while true {
            let client = accept(listener, nil, nil)
            if client < 0 {
                if errno == EINTR || errno == ECONNABORTED { continue }
                exit(1)
            }
            enableNoSigPipe(client)
            var peerUID: uid_t = 0
            var peerGID: gid_t = 0
            guard getpeereid(client, &peerUID, &peerGID) == 0, peerUID == getuid() else {
                close(client)
                continue
            }
            spawnBlockingThread("broker.client") { runtime.serve(client) }
        }
    }
}
