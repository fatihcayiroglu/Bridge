import CoreMedia
import Foundation
import ReplayKit
import VideoToolbox

private let annexBStartCode: [UInt8] = [0, 0, 0, 1]

/// ReplayKit Broadcast Upload Extension (`com.bridge.app.next.broadcast`).
/// Connects to the main Bridge app's call-bound local socket, encodes video frames with VideoToolbox into H.264
/// Annex B (staying within the 50 MB iOS extension memory limit), and fails closed if no call is actively listening.
final class SampleHandler: RPBroadcastSampleHandler, @unchecked Sendable {
    private let queue = DispatchQueue(label: "bridge.broadcast.encoder")
    // Touched only on `queue`.
    private var client: BroadcastSocketClient?
    private var compression: VTCompressionSession?
    private var sentHandshake = false
    private var encodedSize: (width: UInt32, height: UInt32) = (0, 0)
    private var lastAt: CMTime?
    private var lastKeyframeAt: CMTime?
    private var forceKeyframe = true
    private var finished = false

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let socketPath = ScreenBroadcastConfig.defaultSocketPath(),
              let connected = BroadcastSocketClient.connect(path: socketPath) else {
            finishWithNotice("Bridge is not actively sharing a screen in a call.")
            return
        }
        queue.sync {
            self.client = connected
            self.sentHandshake = false
            self.forceKeyframe = true
            self.finished = false
        }
        registerStopNotification()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.controlLoop(connected)
        }
    }

    override func broadcastPaused() {
        queue.async { [weak self] in
            self?.forceKeyframe = true
        }
    }

    override func broadcastResumed() {
        queue.async { [weak self] in
            self?.forceKeyframe = true
        }
    }

    override func broadcastFinished() {
        tearDown()
    }

    private struct SendableImageBuffer: @unchecked Sendable {
        let value: CVImageBuffer
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        // Carry screen video only; never capture app or microphone audio without explicit consent.
        guard sampleBufferType == .video, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let at = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let rawWidth = CVPixelBufferGetWidth(pixels)
        let rawHeight = CVPixelBufferGetHeight(pixels)
        let box = SendableImageBuffer(value: pixels)
        queue.async { [weak self] in
            self?.encodeFrame(pixels: box.value, at: at, rawWidth: rawWidth, rawHeight: rawHeight)
        }
    }

    private func encodeFrame(pixels: CVImageBuffer, at: CMTime, rawWidth: Int, rawHeight: Int) {
        guard !finished, let client else { return }
        let target = BroadcastSizing.fit(width: rawWidth, height: rawHeight)
        if !sentHandshake {
            guard client.sendHandshake(width: target.width, height: target.height) else {
                finishWithNotice("Bridge screen share ended.")
                return
            }
            sentHandshake = true
        }
        if compression == nil || encodedSize != target {
            endCompression()
            compression = makeCompression(width: Int32(target.width), height: Int32(target.height))
            encodedSize = target
            forceKeyframe = true
        }
        guard let compression else { return }

        var requestWhole = false
        if forceKeyframe, lastKeyframeAt.map({ CMTimeGetSeconds(CMTimeSubtract(at, $0)) > 0.5 }) ?? true {
            requestWhole = true
            forceKeyframe = false
            lastKeyframeAt = at
        }
        let properties: CFDictionary? = requestWhole
            ? [kVTEncodeFrameOptionKey_ForceKeyFrame as String: true] as CFDictionary
            : nil
        VTCompressionSessionEncodeFrame(
            compression,
            imageBuffer: pixels,
            presentationTimeStamp: at,
            duration: .invalid,
            frameProperties: properties,
            infoFlagsOut: nil
        ) { [weak self] status, _, sample in
            guard status == noErr, let sample else { return }
            self?.handleEncoded(sample)
        }
    }

    private func handleEncoded(_ sample: CMSampleBuffer) {
        guard CMSampleBufferDataIsReady(sample), let block = CMSampleBufferGetDataBuffer(sample) else { return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let whole = !((attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false)
        var data = Data()
        if whole, let format = CMSampleBufferGetFormatDescription(sample) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
                parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil
            )
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    format, parameterSetIndex: index, parameterSetPointerOut: &pointer, parameterSetSizeOut: &size,
                    parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil
                )
                if status == noErr, let pointer {
                    data.append(contentsOf: annexBStartCode)
                    data.append(pointer, count: size)
                }
            }
        }
        let total = CMBlockBufferGetDataLength(block)
        var raw = [UInt8](repeating: 0, count: total)
        guard CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: &raw) == noErr else { return }
        var at = 0
        while at + 4 <= total {
            let size = Int(raw[at]) << 24 | Int(raw[at + 1]) << 16 | Int(raw[at + 2]) << 8 | Int(raw[at + 3])
            at += 4
            guard size > 0, at + size <= total else { break }
            data.append(contentsOf: annexBStartCode)
            data.append(contentsOf: raw[at..<(at + size)])
            at += size
        }
        guard !data.isEmpty else { return }
        let now = CMSampleBufferGetPresentationTimeStamp(sample)
        let lastsMs = queue.sync { () -> UInt32 in
            let delta = lastAt.map { max(1.0, CMTimeGetSeconds(CMTimeSubtract(now, $0)) * 1_000.0) } ?? 33.0
            lastAt = now
            return UInt32(min(delta, 1_000.0))
        }
        let activeClient = queue.sync { finished ? nil : client }
        guard let activeClient else { return }
        if !activeClient.sendFrame(BroadcastFrame(whole: whole, lastsMs: lastsMs, data: data)) {
            finishWithNotice("Bridge screen share stopped.")
        }
    }

    private func makeCompression(width: Int32, height: Int32) -> VTCompressionSession? {
        var made: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: nil, width: width, height: height, codecType: kCMVideoCodecType_H264,
            encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil,
            outputCallback: nil, refcon: nil, compressionSessionOut: &made
        )
        guard status == noErr, let made else { return nil }
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: 60))
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: 1_500_000))
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: 30))
        VTCompressionSessionPrepareToEncodeFrames(made)
        return made
    }

    private func endCompression() {
        if let compression {
            VTCompressionSessionCompleteFrames(compression, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(compression)
        }
        compression = nil
        lastAt = nil
    }

    private func controlLoop(_ connected: BroadcastSocketClient) {
        while let cmd = connected.readControl() {
            switch cmd {
            case .requestKeyframe:
                queue.async { [weak self] in
                    self?.forceKeyframe = true
                }
            case .stopBroadcast:
                finishWithNotice("Bridge screen share stopped.")
                return
            }
        }
        finishWithNotice("Bridge screen share ended.")
    }

    private func registerStopNotification() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let observer = Unmanaged.passUnretained(self).toOpaque()
        CFNotificationCenterAddObserver(
            center,
            observer,
            { _, observer, _, _, _ in
                guard let observer else { return }
                let handler = Unmanaged<SampleHandler>.fromOpaque(observer).takeUnretainedValue()
                handler.finishWithNotice("Bridge screen share stopped.")
            },
            ScreenBroadcastConfig.stopNotification as CFString,
            nil,
            .deliverImmediately
        )
    }

    private func unregisterStopNotification() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let observer = Unmanaged.passUnretained(self).toOpaque()
        CFNotificationCenterRemoveObserver(
            center,
            observer,
            CFNotificationName(ScreenBroadcastConfig.stopNotification as CFString),
            nil
        )
    }

    private func finishWithNotice(_ message: String) {
        let shouldFinish = queue.sync { () -> Bool in
            if finished { return false }
            finished = true
            endCompression()
            client?.close()
            client = nil
            return true
        }
        guard shouldFinish else { return }
        unregisterStopNotification()
        let error = NSError(
            domain: ScreenBroadcastConfig.extensionBundleId,
            code: 0,
            userInfo: [NSLocalizedFailureReasonErrorKey: message]
        )
        finishBroadcastWithError(error)
    }

    private func tearDown() {
        queue.sync {
            finished = true
            endCompression()
            client?.close()
            client = nil
        }
        unregisterStopNotification()
    }
}
