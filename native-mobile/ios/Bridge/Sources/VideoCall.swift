import AVFoundation
import SwiftUI
import UIKit
import VideoToolbox

/// What this iPhone's VideoToolbox reads and writes: H.264, by its chip. It has no codec for VP8, so a picture written
/// in VP8 is listed and said to be unreadable (rust/bridge-mobile/src/video.rs).
enum PhoneCodecs {
    static func tell(_ bridge: Bridge) {
        bridge.setVideoCodecs(read: [.h264], write: [.h264])
    }
}

private let startCode: [UInt8] = [0, 0, 0, 1]

/// The units of an H.264 picture in Annex B, without their start codes.
func annexBUnits(_ data: Data) -> [Data] {
    let bytes = [UInt8](data)
    var units: [Data] = []
    var begin: Int?
    var at = 0
    while at + 3 <= bytes.count {
        if bytes[at] == 0, bytes[at + 1] == 0, bytes[at + 2] == 1 {
            if let begin {
                var end = at
                while end > begin, bytes[end - 1] == 0 { end -= 1 }
                units.append(Data(bytes[begin..<end]))
            }
            begin = at + 3
            at += 3
        } else {
            at += 1
        }
    }
    if let begin, begin < bytes.count { units.append(Data(bytes[begin...])) }
    return units
}

enum CameraTrouble {
    case notAllowed, none, failed

    var text: String {
        switch self {
        case .notAllowed: return String(localized: "call_camera_not_allowed")
        case .none: return String(localized: "call_no_camera")
        case .failed: return String(localized: "call_camera_failed")
        }
    }
}

/// The camera in a call: AVFoundation's pictures, written by VideoToolbox in the codec the core asks for. Only while
/// the call's screen is shown: iOS gives the camera to no app behind others.
final class CameraWriter: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    let capture = AVCaptureSession()
    private let bridge: Bridge
    private let queue = DispatchQueue(label: "bridge.camera")
    // Touched only on `queue`.
    private var compression: VTCompressionSession?
    private var turn: UInt32 = .max
    private var lastAt: CMTime?
    private var wholeAskedAt: CMTime?
    private var going = false

    init(bridge: Bridge) {
        self.bridge = bridge
    }

    /// Opens the camera, once the core sends what it writes.
    func start() -> CameraTrouble? {
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return .notAllowed }
        let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
            ?? AVCaptureDevice.default(for: .video)
        guard let device else { return CameraTrouble.none }
        guard let input = try? AVCaptureDeviceInput(device: device) else { return .failed }
        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: queue)
        capture.beginConfiguration()
        if capture.canSetSessionPreset(.vga640x480) { capture.sessionPreset = .vga640x480 }
        guard capture.canAddInput(input), capture.canAddOutput(output) else {
            capture.commitConfiguration()
            return .failed
        }
        capture.addInput(input)
        capture.addOutput(output)
        capture.commitConfiguration()
        queue.async {
            self.going = true
            self.capture.startRunning()
        }
        return nil
    }

    func stop() {
        queue.async {
            self.going = false
            self.capture.stopRunning()
            self.capture.inputs.forEach { self.capture.removeInput($0) }
            self.capture.outputs.forEach { self.capture.removeOutput($0) }
            self.endCompression()
        }
    }

    private func endCompression() {
        if let compression {
            VTCompressionSessionCompleteFrames(compression, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(compression)
        }
        compression = nil
        turn = .max
        lastAt = nil
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard going, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        // The camera went off in the core (the call ended): it goes here too.
        guard let ask = bridge.cameraAsk() else {
            going = false
            capture.stopRunning()
            endCompression()
            return
        }
        guard ask.codec == .h264 else { return }
        if ask.turn != turn || compression == nil {
            endCompression()
            compression = makeCompression(width: Int32(CVPixelBufferGetWidth(pixels)), height: Int32(CVPixelBufferGetHeight(pixels)))
            turn = ask.turn
        }
        guard let compression else { return }
        let at = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        // A picture that stands for itself, at most twice a second however often it is asked for.
        var force = false
        if ask.whole, wholeAskedAt.map({ CMTimeGetSeconds(CMTimeSubtract(at, $0)) > 0.5 }) ?? true {
            force = true
            wholeAskedAt = at
        }
        let properties: CFDictionary? = force ? [kVTEncodeFrameOptionKey_ForceKeyFrame as String: true] as CFDictionary : nil
        VTCompressionSessionEncodeFrame(
            compression, imageBuffer: pixels, presentationTimeStamp: at, duration: .invalid,
            frameProperties: properties, infoFlagsOut: nil
        ) { [weak self] status, _, sample in
            guard status == noErr, let sample else { return }
            self?.written(sample)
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
        // What every reader of the room reads: the baseline the server offers (42e01f).
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: 60))
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: 800_000))
        VTSessionSetProperty(made, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: 30))
        VTCompressionSessionPrepareToEncodeFrames(made)
        return made
    }

    /// A picture VideoToolbox wrote (each unit after its length): to the core in Annex B, the parameter sets before
    /// one that stands for itself.
    private func written(_ sample: CMSampleBuffer) {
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
                    data.append(contentsOf: startCode)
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
            data.append(contentsOf: startCode)
            data.append(contentsOf: raw[at..<(at + size)])
            at += size
        }
        guard !data.isEmpty else { return }
        let now = CMSampleBufferGetPresentationTimeStamp(sample)
        let lasts = lastAt.map { max(0, CMTimeGetSeconds(CMTimeSubtract(now, $0)) * 1_000) } ?? 33
        lastAt = now
        _ = bridge.cameraWritten(codec: .h264, data: data, whole: whole, lastsMs: UInt32(min(lasts, 1_000)))
    }
}

/// The others' pictures: taken from the core as they came and read by the system straight onto each tile's layer. A
/// reader begins with a picture that stands for itself; one that loses its way asks for another.
final class PictureReader: @unchecked Sendable {
    private let bridge: Bridge
    private let lock = NSLock()
    // Guarded by `lock`.
    private var layers: [String: AVSampleBufferDisplayLayer] = [:]
    private var formats: [String: CMVideoFormatDescription] = [:]
    private let timer: DispatchSourceTimer

    init(bridge: Bridge) {
        self.bridge = bridge
        timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "bridge.call.pictures"))
        timer.schedule(deadline: .now(), repeating: .milliseconds(10))
        timer.setEventHandler { [weak self] in self?.read() }
        timer.resume()
    }

    /// A tile shows the pictures of `producerId` on `layer`; `nil` once it is gone.
    func show(_ producerId: String, on layer: AVSampleBufferDisplayLayer?) {
        lock.lock()
        layers[producerId] = layer
        formats[producerId] = nil
        lock.unlock()
        if layer != nil { bridge.askWholePicture(producerId: producerId) }
    }

    func close() {
        timer.cancel()
        lock.lock()
        layers = [:]
        formats = [:]
        lock.unlock()
    }

    private func read() {
        for picture in bridge.callPictures() where picture.codec == .h264 {
            lock.lock()
            let layer = layers[picture.producerId]
            var format = formats[picture.producerId]
            if layer != nil, picture.whole, let made = Self.format(of: picture.data) {
                format = made
                formats[picture.producerId] = made
            }
            lock.unlock()
            guard let layer else { continue }
            guard let format, let sample = Self.sample(of: picture.data, format: format) else {
                bridge.askWholePicture(producerId: picture.producerId)
                continue
            }
            let renderer = layer.sampleBufferRenderer
            if renderer.status == .failed {
                renderer.flush()
                lock.lock()
                formats[picture.producerId] = nil
                lock.unlock()
                bridge.askWholePicture(producerId: picture.producerId)
                continue
            }
            renderer.enqueue(sample)
        }
    }

    /// The format a picture that stands for itself gives, from its parameter sets.
    private static func format(of data: Data) -> CMVideoFormatDescription? {
        let units = annexBUnits(data)
        guard let sps = units.first(where: { ($0.first ?? 0) & 0x1f == 7 }),
              let pps = units.first(where: { ($0.first ?? 0) & 0x1f == 8 }) else { return nil }
        let spsBytes = [UInt8](sps)
        let ppsBytes = [UInt8](pps)
        var made: CMFormatDescription?
        let status = spsBytes.withUnsafeBufferPointer { s in
            ppsBytes.withUnsafeBufferPointer { p -> OSStatus in
                guard let sBase = s.baseAddress, let pBase = p.baseAddress else { return -1 }
                let pointers = [sBase, pBase]
                let sizes = [spsBytes.count, ppsBytes.count]
                return CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    allocator: kCFAllocatorDefault, parameterSetCount: 2, parameterSetPointers: pointers,
                    parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &made
                )
            }
        }
        return status == noErr ? made : nil
    }

    /// A picture as the system reads it: each unit after its length, shown as soon as it is read.
    private static func sample(of data: Data, format: CMVideoFormatDescription) -> CMSampleBuffer? {
        var avcc: [UInt8] = []
        for unit in annexBUnits(data) {
            let kind = (unit.first ?? 0) & 0x1f
            if kind == 7 || kind == 8 { continue }
            let size = UInt32(unit.count)
            avcc += [UInt8(size >> 24), UInt8(size >> 16 & 0xff), UInt8(size >> 8 & 0xff), UInt8(size & 0xff)]
            avcc += unit
        }
        guard !avcc.isEmpty else { return nil }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(
            allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: avcc.count, blockAllocator: nil,
            customBlockSource: nil, offsetToData: 0, dataLength: avcc.count, flags: kCMBlockBufferAssureMemoryNowFlag,
            blockBufferOut: &block
        ) == noErr, let block else { return nil }
        guard CMBlockBufferReplaceDataBytes(with: avcc, blockBuffer: block, offsetIntoDestination: 0, dataLength: avcc.count) == noErr
        else { return nil }
        var sample: CMSampleBuffer?
        var sizes = [avcc.count]
        guard CMSampleBufferCreateReady(
            allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format, sampleCount: 1,
            sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1, sampleSizeArray: &sizes,
            sampleBufferOut: &sample
        ) == noErr, let sample else { return nil }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
           CFArrayGetCount(attachments) > 0 {
            let first = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(
                first,
                Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
            )
        }
        return sample
    }
}

/// The camera of this phone, shown as it is taken.
struct CameraPreview: UIViewRepresentable {
    let writer: CameraWriter

    final class Shown: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer? { layer as? AVCaptureVideoPreviewLayer }
    }

    func makeUIView(context: Context) -> Shown {
        let view = Shown()
        view.preview?.session = writer.capture
        view.preview?.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ view: Shown, context: Context) {}
}

/// One of the others' pictures, read by the system onto its layer.
struct PictureTile: UIViewRepresentable {
    let producerId: String
    let reader: PictureReader

    final class Shown: UIView {
        override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
        var pictures: AVSampleBufferDisplayLayer? { layer as? AVSampleBufferDisplayLayer }
    }

    /// What the tile was shown for, so that it is let go when it goes.
    final class Coordinator {
        let producerId: String
        let reader: PictureReader

        init(producerId: String, reader: PictureReader) {
            self.producerId = producerId
            self.reader = reader
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(producerId: producerId, reader: reader) }

    func makeUIView(context: Context) -> Shown {
        let view = Shown()
        view.pictures?.videoGravity = .resizeAspect
        reader.show(producerId, on: view.pictures)
        return view
    }

    func updateUIView(_ view: Shown, context: Context) {}

    static func dismantleUIView(_ view: Shown, coordinator: Coordinator) {
        coordinator.reader.show(coordinator.producerId, on: nil)
    }
}

/// The camera of this phone and the others' pictures; the camera goes off when this screen is left.
struct VideoSection: View {
    let call: CallView
    @EnvironmentObject private var session: Session
    @State private var writer: CameraWriter?
    @State private var reader: PictureReader?
    @State private var trouble: CameraTrouble?

    var body: some View {
        Section {
            if let trouble { Text(trouble.text).foregroundStyle(.red) }
            Button(call.camera ? String(localized: "call_camera_off") : String(localized: "call_camera_on")) {
                Task { await toggle() }
            }
            if session.screenShareStatus == .failed {
                Text(String(localized: "call_screen_failed")).foregroundStyle(.red)
            }
            if call.screen || session.screenShareStatus == .sharing {
                HStack {
                    Text(String(localized: "call_screen_sharing")).foregroundStyle(.secondary)
                    Spacer()
                    Button(String(localized: "call_screen_off"), role: .destructive) {
                        session.stopScreenShare()
                    }
                }
            } else {
                HStack {
                    Text(String(localized: "call_screen_on"))
                    Spacer()
                    BroadcastPickerButton {
                        session.armScreenShare()
                    }
                    .frame(width: 44, height: 44)
                    .accessibilityLabel(String(localized: "call_screen_on"))
                }
            }
            if call.camera, let writer {
                CameraPreview(writer: writer)
                    .aspectRatio(4 / 3, contentMode: .fit)
                    .accessibilityLabel(String(localized: "call_kind_camera"))
            }
            ForEach(call.videos, id: \.producerId) { video in
                let label = (call.people.first { $0.userId == video.userId }?.name ?? "") + " · "
                    + (video.screen ? String(localized: "call_kind_screen") : String(localized: "call_kind_camera"))
                Text(label).font(.caption)
                if video.unreadable {
                    Text(String(localized: "call_video_unreadable")).foregroundStyle(.secondary)
                } else if let reader {
                    PictureTile(producerId: video.producerId, reader: reader)
                        .aspectRatio(4 / 3, contentMode: .fit)
                        .accessibilityLabel(label)
                }
            }
        }
        .onAppear {
            if reader == nil { reader = session.pictureReader() }
        }
        .onDisappear {
            writer?.stop()
            reader?.close()
            reader = nil
            Task { await session.stopCamera() }
        }
    }

    private func toggle() async {
        trouble = nil
        if call.camera {
            writer?.stop()
            await session.stopCamera()
            return
        }
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            trouble = .notAllowed
            return
        }
        guard await session.startCamera(width: 640, height: 480) != nil else {
            trouble = .failed
            return
        }
        let made = writer ?? session.cameraWriter()
        writer = made
        if let problem = made?.start() {
            trouble = problem
            await session.stopCamera()
        }
    }
}

/// The camera of this phone and the other's pictures in a video call between two people; the camera goes off when
/// this is left, as in a channel's call.
struct RingPictures: View {
    let ring: RingView
    @EnvironmentObject private var session: Session
    @State private var writer: CameraWriter?
    @State private var reader: PictureReader?
    @State private var trouble: CameraTrouble?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let trouble { Text(trouble.text).foregroundStyle(.red) }
            Button(ring.camera ? String(localized: "call_camera_off") : String(localized: "call_camera_on")) {
                Task { await toggle() }
            }
            .buttonStyle(.bordered)
            if ring.camera, let writer {
                CameraPreview(writer: writer)
                    .aspectRatio(4 / 3, contentMode: .fit)
                    .accessibilityLabel(String(localized: "call_kind_camera"))
            }
            ForEach(ring.videos, id: \.producerId) { video in
                let label = ring.name + " · "
                    + (video.screen ? String(localized: "call_kind_screen") : String(localized: "call_kind_camera"))
                Text(label).font(.caption)
                if video.unreadable {
                    Text(String(localized: "call_video_unreadable")).foregroundStyle(.secondary)
                } else if let reader {
                    PictureTile(producerId: video.producerId, reader: reader)
                        .aspectRatio(4 / 3, contentMode: .fit)
                        .accessibilityLabel(label)
                }
            }
        }
        .onAppear {
            if reader == nil { reader = session.pictureReader() }
        }
        .onDisappear {
            writer?.stop()
            reader?.close()
            reader = nil
            Task { await session.stopCamera() }
        }
    }

    private func toggle() async {
        trouble = nil
        if ring.camera {
            writer?.stop()
            await session.stopCamera()
            return
        }
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            trouble = .notAllowed
            return
        }
        guard await session.startCamera(width: 640, height: 480) != nil else {
            trouble = .failed
            return
        }
        let made = writer ?? session.cameraWriter()
        writer = made
        if let problem = made?.start() {
            trouble = problem
            await session.stopCamera()
        }
    }
}
