import Darwin
import Foundation

/// Shared constants and binary framing between the Bridge iOS app and its ReplayKit Broadcast Upload Extension.
/// Both targets live in the same App Group container (`group.com.bridge.app.next`) and exchange encoded H.264 Annex B
/// frames over a local Unix domain socket that exists only while a call-bound screen share is armed.
enum ScreenBroadcastConfig {
    static let appGroup = "group.com.bridge.app.next"
    static let extensionBundleId = "com.bridge.app.next.broadcast"
    static let socketFilename = "bridge-screen.sock"
    static let stopNotification = "com.bridge.app.next.broadcast.stop"
    /// Matches `PICTURE_AT_MOST` in `rust/bridge-mobile/src/video.rs`.
    static let maxFrameBytes = 4 * 1024 * 1024
    static let maxDimension: UInt32 = 1280
    static let minDimension: UInt32 = 16

    static func defaultSocketPath() -> String? {
        guard let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else {
            return nil
        }
        return url.appendingPathComponent(socketFilename).path
    }
}

/// Bounded even capture dimensions that stay within H.264 Baseline Level 3.1 even for large or portrait screens.
enum BroadcastSizing {
    static func fit(width: Int, height: Int) -> (width: UInt32, height: UInt32) {
        let clampedW = max(Int(ScreenBroadcastConfig.minDimension), width)
        let clampedH = max(Int(ScreenBroadcastConfig.minDimension), height)
        let longest = max(clampedW, clampedH)
        let limit = Int(ScreenBroadcastConfig.maxDimension)
        let scale = longest > limit ? Double(limit) / Double(longest) : 1.0
        let scaledW = max(Int(ScreenBroadcastConfig.minDimension), Int((Double(clampedW) * scale).rounded()))
        let scaledH = max(Int(ScreenBroadcastConfig.minDimension), Int((Double(clampedH) * scale).rounded()))
        let evenW = max(Int(ScreenBroadcastConfig.minDimension), scaledW & ~1)
        let evenH = max(Int(ScreenBroadcastConfig.minDimension), scaledH & ~1)
        return (UInt32(evenW), UInt32(evenH))
    }
}

/// Control messages from the main app to the ReplayKit broadcast extension (1 byte each).
enum BroadcastControl: UInt8, Sendable, Equatable {
    case requestKeyframe = 0x01
    case stopBroadcast = 0x02
}

/// Initial handshake from the broadcast extension to the main app once the first video buffer arrives.
struct BroadcastHandshake: Sendable, Equatable {
    static let magic: [UInt8] = [0x42, 0x52, 0x53, 0x31] // "BRS1"
    static let byteCount = 12

    let width: UInt32
    let height: UInt32

    func encode() -> [UInt8] {
        var bytes = Self.magic
        bytes += bigEndian(width)
        bytes += bigEndian(height)
        return bytes
    }

    static func decode(_ bytes: [UInt8]) -> BroadcastHandshake? {
        guard bytes.count == byteCount, Array(bytes[0..<4]) == magic else { return nil }
        let width = readUInt32(bytes, at: 4)
        let height = readUInt32(bytes, at: 8)
        guard (ScreenBroadcastConfig.minDimension...1920).contains(width),
              (ScreenBroadcastConfig.minDimension...1920).contains(height) else {
            return nil
        }
        return BroadcastHandshake(width: width, height: height)
    }
}

/// Encoded H.264 Annex B frame carried from the broadcast extension to the main app.
struct BroadcastFrame: Sendable, Equatable {
    static let magic: [UInt8] = [0x42, 0x52, 0x46, 0x31] // "BRF1"
    static let headerByteCount = 13

    let whole: Bool
    let lastsMs: UInt32
    let data: Data

    func encodeHeader() -> [UInt8]? {
        guard !data.isEmpty, data.count <= ScreenBroadcastConfig.maxFrameBytes else { return nil }
        var bytes = Self.magic
        bytes.append(whole ? 0x01 : 0x00)
        bytes += bigEndian(min(max(lastsMs, 1), 1_000))
        bytes += bigEndian(UInt32(data.count))
        return bytes
    }

    static func decodeHeader(_ bytes: [UInt8]) -> (whole: Bool, lastsMs: UInt32, length: Int)? {
        guard bytes.count == headerByteCount, Array(bytes[0..<4]) == magic else { return nil }
        let flags = bytes[4]
        if (flags & ~0x01) != 0 { return nil }
        let lastsMs = min(max(readUInt32(bytes, at: 5), 1), 1_000)
        let length = Int(readUInt32(bytes, at: 9))
        guard length > 0, length <= ScreenBroadcastConfig.maxFrameBytes else { return nil }
        return ((flags & 0x01) != 0, lastsMs, length)
    }
}

private func bigEndian(_ value: UInt32) -> [UInt8] {
    [
        UInt8((value >> 24) & 0xff),
        UInt8((value >> 16) & 0xff),
        UInt8((value >> 8) & 0xff),
        UInt8(value & 0xff),
    ]
}

private func readUInt32(_ bytes: [UInt8], at offset: Int) -> UInt32 {
    (UInt32(bytes[offset]) << 24)
        | (UInt32(bytes[offset + 1]) << 16)
        | (UInt32(bytes[offset + 2]) << 8)
        | UInt32(bytes[offset + 3])
}

/// Low-level POSIX socket helpers shared by both ends.
enum BroadcastSocketIO {
    static func makeAddress(path: String) -> (addr: sockaddr_un, length: socklen_t)? {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let utf8 = Array(path.utf8)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
        guard !utf8.isEmpty, utf8.count < maxLen else { return nil }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: maxLen) { dest in
                for (index, byte) in utf8.enumerated() {
                    dest[index] = CChar(bitPattern: byte)
                }
                dest[utf8.count] = 0
            }
        }
        let length = socklen_t(MemoryLayout<sa_family_t>.size + MemoryLayout<UInt8>.size + utf8.count + 1)
        return (addr, length)
    }

    static func disableSigpipe(_ fd: Int32) {
        var one: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    }

    static func writeAll(_ fd: Int32, bytes: [UInt8]) -> Bool {
        var written = 0
        return bytes.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            while written < bytes.count {
                let n = Darwin.send(fd, base.advanced(by: written), bytes.count - written, 0)
                if n > 0 {
                    written += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
    }

    static func writeAll(_ fd: Int32, data: Data) -> Bool {
        var written = 0
        let count = data.count
        return data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            while written < count {
                let n = Darwin.send(fd, base.advanced(by: written), count - written, 0)
                if n > 0 {
                    written += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
    }

    static func readExact(_ fd: Int32, count: Int) -> [UInt8]? {
        var buffer = [UInt8](repeating: 0, count: count)
        var offset = 0
        let ok = buffer.withUnsafeMutableBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return count == 0 }
            while offset < count {
                let n = Darwin.recv(fd, base.advanced(by: offset), count - offset, 0)
                if n > 0 {
                    offset += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
        return ok ? buffer : nil
    }
}

/// Client side used inside the ReplayKit Broadcast Upload Extension (and in tests).
final class BroadcastSocketClient: @unchecked Sendable {
    private let fd: Int32
    private let writeLock = NSLock()
    private let closedLock = NSLock()
    private var closed = false

    private init(fd: Int32) {
        self.fd = fd
    }

    static func connect(path: String) -> BroadcastSocketClient? {
        guard let (address, length) = BroadcastSocketIO.makeAddress(path: path) else { return nil }
        var addr = address
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        BroadcastSocketIO.disableSigpipe(fd)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, length)
            }
        }
        guard rc == 0 else {
            Darwin.close(fd)
            return nil
        }
        return BroadcastSocketClient(fd: fd)
    }

    func sendHandshake(width: UInt32, height: UInt32) -> Bool {
        writeLock.withLock {
            guard !isClosed else { return false }
            let handshake = BroadcastHandshake(width: width, height: height)
            return BroadcastSocketIO.writeAll(fd, bytes: handshake.encode())
        }
    }

    func sendFrame(_ frame: BroadcastFrame) -> Bool {
        guard let header = frame.encodeHeader() else { return false }
        return writeLock.withLock {
            guard !isClosed else { return false }
            guard BroadcastSocketIO.writeAll(fd, bytes: header) else { return false }
            return BroadcastSocketIO.writeAll(fd, data: frame.data)
        }
    }

    /// Blocks until the main app sends a 1-byte control command or closes the socket.
    func readControl() -> BroadcastControl? {
        guard let bytes = BroadcastSocketIO.readExact(fd, count: 1), let first = bytes.first else {
            return nil
        }
        return BroadcastControl(rawValue: first)
    }

    private var isClosed: Bool {
        closedLock.withLock { closed }
    }

    func close() {
        let shouldClose = closedLock.withLock { () -> Bool in
            if closed { return false }
            closed = true
            return true
        }
        if shouldClose {
            _ = Darwin.shutdown(fd, SHUT_RDWR)
            Darwin.close(fd)
        }
    }

    deinit {
        close()
    }
}

/// Server side used inside the main Bridge app (and in tests) to accept one ReplayKit broadcast session at a time.
final class BroadcastSocketServer: @unchecked Sendable {
    private let path: String
    private let listenFd: Int32
    private let lock = NSLock()
    private var clientFd: Int32 = -1
    private var stopped = false

    private init(path: String, listenFd: Int32) {
        self.path = path
        self.listenFd = listenFd
    }

    static func bind(path: String) -> BroadcastSocketServer? {
        guard let (address, length) = BroadcastSocketIO.makeAddress(path: path) else { return nil }
        var addr = address
        _ = Darwin.unlink(path)
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        BroadcastSocketIO.disableSigpipe(fd)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, length)
            }
        }
        guard rc == 0, Darwin.listen(fd, 1) == 0 else {
            Darwin.close(fd)
            _ = Darwin.unlink(path)
            return nil
        }
        return BroadcastSocketServer(path: path, listenFd: fd)
    }

    /// Blocks until the broadcast extension connects, or returns `nil` once stopped.
    func acceptConnection() -> Int32? {
        let fd = Darwin.accept(listenFd, nil, nil)
        guard fd >= 0 else { return nil }
        BroadcastSocketIO.disableSigpipe(fd)
        let accepted = lock.withLock { () -> Bool in
            if stopped { return false }
            if clientFd >= 0 {
                _ = Darwin.shutdown(clientFd, SHUT_RDWR)
                Darwin.close(clientFd)
            }
            clientFd = fd
            return true
        }
        if !accepted {
            Darwin.close(fd)
            return nil
        }
        return fd
    }

    func sendControl(_ control: BroadcastControl) {
        let fd = lock.withLock { clientFd }
        guard fd >= 0 else { return }
        _ = BroadcastSocketIO.writeAll(fd, bytes: [control.rawValue])
    }

    func close() {
        let (lfd, cfd) = lock.withLock { () -> (Int32, Int32) in
            if stopped { return (-1, -1) }
            stopped = true
            let c = clientFd
            clientFd = -1
            return (listenFd, c)
        }
        if cfd >= 0 {
            _ = BroadcastSocketIO.writeAll(cfd, bytes: [BroadcastControl.stopBroadcast.rawValue])
            _ = Darwin.shutdown(cfd, SHUT_RDWR)
            Darwin.close(cfd)
        }
        if lfd >= 0 {
            _ = Darwin.shutdown(lfd, SHUT_RDWR)
            Darwin.close(lfd)
            _ = Darwin.unlink(path)
        }
    }

    deinit {
        close()
    }
}
