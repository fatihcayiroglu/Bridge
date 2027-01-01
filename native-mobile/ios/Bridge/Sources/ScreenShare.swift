import Foundation
import ReplayKit
import SwiftUI
import UIKit

/// Status of the iOS ReplayKit screen share bound to the current call.
enum ScreenShareStatus: Equatable, Sendable {
    case idle
    case armed
    case sharing
    case failed
}

/// Receives H.264 Annex B screen frames from the ReplayKit Broadcast Upload Extension over the App Group Unix socket
/// and hands them to the call-bound `ScreenShare` handle in `rust/bridge-mobile/src/video.rs`.
final class ScreenBroadcastReceiver: @unchecked Sendable {
    private let share: ScreenShare
    private let server: BroadcastSocketServer
    private let onStatus: @Sendable (ScreenShareStatus) -> Void
    private let lock = NSLock()
    private var stopped = false

    init?(
        share: ScreenShare,
        socketPath: String? = ScreenBroadcastConfig.defaultSocketPath(),
        onStatus: @escaping @Sendable (ScreenShareStatus) -> Void
    ) {
        guard let socketPath, let server = BroadcastSocketServer.bind(path: socketPath) else {
            return nil
        }
        self.share = share
        self.server = server
        self.onStatus = onStatus
    }

    func begin() {
        onStatus(.armed)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.runLoop()
        }
    }

    func stop() {
        let shouldStop = lock.withLock { () -> Bool in
            if stopped { return false }
            stopped = true
            return true
        }
        guard shouldStop else { return }
        share.revoke()
        server.close()
        postStopNotification()
        let share = self.share
        Task { await share.stop() }
        onStatus(.idle)
    }

    private func postStopNotification() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterPostNotification(
            center,
            CFNotificationName(ScreenBroadcastConfig.stopNotification as CFString),
            nil,
            nil,
            true
        )
    }

    private func isStopped() -> Bool {
        lock.withLock { stopped }
    }

    private func runLoop() {
        guard let fd = server.acceptConnection() else {
            if !isStopped() {
                finish(failed: false)
            }
            return
        }
        guard let handshakeBytes = BroadcastSocketIO.readExact(fd, count: BroadcastHandshake.byteCount),
              let handshake = BroadcastHandshake.decode(handshakeBytes) else {
            finish(failed: true)
            return
        }

        let started = startShareSync(width: handshake.width, height: handshake.height)
        guard started else {
            finish(failed: true)
            return
        }
        onStatus(.sharing)

        while !isStopped() {
            guard let headerBytes = BroadcastSocketIO.readExact(fd, count: BroadcastFrame.headerByteCount),
                  let header = BroadcastFrame.decodeHeader(headerBytes) else {
                break
            }
            guard let payloadBytes = BroadcastSocketIO.readExact(fd, count: header.length) else {
                break
            }
            guard let ask = share.ask() else {
                break
            }
            if ask.codec != .h264 {
                continue
            }
            if ask.whole {
                server.sendControl(.requestKeyframe)
            }
            _ = share.written(
                codec: .h264,
                turn: ask.turn,
                data: Data(payloadBytes),
                whole: header.whole,
                lastsMs: header.lastsMs
            )
        }

        finish(failed: false)
    }

    private func startShareSync(width: UInt32, height: UInt32) -> Bool {
        let semaphore = DispatchSemaphore(value: 0)
        let box = ResultBox()
        let share = self.share
        Task {
            do {
                box.value = try await share.start(width: width, height: height)
            } catch {
                box.value = false
            }
            semaphore.signal()
        }
        semaphore.wait()
        return box.value
    }

    private func finish(failed: Bool) {
        let shouldFinish = lock.withLock { () -> Bool in
            if stopped { return false }
            stopped = true
            return true
        }
        guard shouldFinish else { return }
        share.revoke()
        server.close()
        postStopNotification()
        let share = self.share
        Task { await share.stop() }
        onStatus(failed ? .failed : .idle)
    }
}

private final class ResultBox: @unchecked Sendable {
    var value = false
}

/// Apple's mandatory ReplayKit broadcast picker bound to Bridge's upload extension (`com.bridge.app.next.broadcast`).
/// Tapping triggers the system screen-broadcast consent sheet; tapping first arms the call-bound socket in `Session`.
struct BroadcastPickerButton: UIViewRepresentable {
    let onTap: () -> Void

    final class Coordinator: NSObject {
        let onTap: () -> Void
        init(onTap: @escaping () -> Void) { self.onTap = onTap }
        @objc func tapped() { onTap() }
    }

    func makeCoordinator() -> Coordinator { Coordinator(onTap: onTap) }

    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        picker.preferredExtension = ScreenBroadcastConfig.extensionBundleId
        picker.showsMicrophoneButton = false
        for subview in picker.subviews {
            if let button = subview as? UIButton {
                button.addTarget(context.coordinator, action: #selector(Coordinator.tapped), for: .touchUpInside)
            }
        }
        return picker
    }

    func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {}
}
