import AVFoundation

/// The phone's microphone and speaker for a voice call (rust/bridge-mobile/src/call.rs): 48 kHz 16-bit samples to and
/// from the core, the microphone's mono and the speaker's for both ears. The system's voice processing is on (the voice chat mode), so the speaker's echo is taken out
/// before anything is sent. The audio background mode keeps the call going behind other apps.
final class CallAudio: @unchecked Sendable {
    private let engine = AVAudioEngine()
    private let bridge: Bridge
    private let wanted = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 48_000, channels: 1, interleaved: true)
    private var listening = false

    init(bridge: Bridge) {
        self.bridge = bridge
    }

    /// Whether it was started with the microphone.
    private(set) var hears = false

    /// `hears`: the microphone may be used; without it the call is only heard.
    func start(hears: Bool) throws {
        self.hears = hears
        let system = AVAudioSession.sharedInstance()
        try system.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker])
        try system.setPreferredSampleRate(48_000)
        try system.setActive(true)
        let bridge = self.bridge
        if hears, let wanted {
            let input = engine.inputNode
            try input.setVoiceProcessingEnabled(true)
            let format = input.outputFormat(forBus: 0)
            if let converter = AVAudioConverter(from: format, to: wanted) {
                let turning = Turning(converter: converter, into: wanted)
                input.installTap(onBus: 0, bufferSize: 960, format: format) { buffer, _ in
                    if let pcm = turning.samples(of: buffer) { bridge.microphone(pcm: pcm) }
                }
                listening = true
            }
        }
        // Both ears: in the world, voices come from where people stand.
        guard let played = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2) else { return }
        let source = AVAudioSourceNode(format: played) { _, _, frames, list in
            let pcm = bridge.speakerStereo(count: UInt32(frames))
            let out = UnsafeMutableAudioBufferListPointer(list)
            guard out.count >= 2,
                  let left = out[0].mData?.assumingMemoryBound(to: Float.self),
                  let right = out[1].mData?.assumingMemoryBound(to: Float.self) else { return noErr }
            pcm.withUnsafeBytes { raw in
                let given = raw.bindMemory(to: Int16.self)
                for at in 0..<Int(frames) {
                    let l = 2 * at, r = 2 * at + 1
                    left[at] = r < given.count ? Float(Int16(littleEndian: given[l])) / 32_768 : 0
                    right[at] = r < given.count ? Float(Int16(littleEndian: given[r])) / 32_768 : 0
                }
            }
            return noErr
        }
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: played)
        try engine.start()
    }

    func stop() {
        if listening { engine.inputNode.removeTap(onBus: 0) }
        listening = false
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// The microphone's buffers, in whatever the hardware gives, turned into what the core takes.
private final class Turning: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let into: AVAudioFormat

    init(converter: AVAudioConverter, into: AVAudioFormat) {
        self.converter = converter
        self.into = into
    }

    func samples(of buffer: AVAudioPCMBuffer) -> Data? {
        let ratio = into.sampleRate / buffer.format.sampleRate
        let room = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: into, frameCapacity: room) else { return nil }
        let given = Given()
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, state in
            if given.done {
                state.pointee = .noDataNow
                return nil
            }
            given.done = true
            state.pointee = .haveData
            return buffer
        }
        guard status != .error, out.frameLength > 0, let channel = out.int16ChannelData else { return nil }
        return Data(bytes: channel[0], count: Int(out.frameLength) * 2)
    }
}

private final class Given: @unchecked Sendable {
    var done = false
}
