import AVFoundation
import UIKit

/// Bridge's sounds on iOS: the core's notes (the same as the web's and the desktop's), played as an ambient
/// sound, so the ring/silent switch decides whether they are heard and other audio is not stopped. The same
/// words are said to VoiceOver, also when the phone is silent.
@MainActor
final class Cues {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)
    private var made: [Cue: AVAudioPCMBuffer] = [:]
    private var ready = false

    func play(_ cue: Cue, from: String) {
        UIAccessibility.post(notification: .announcement, argument: Cues.words(cue, from: from))
        guard let buffer = buffer(cue), prepare() else { return }
        player.scheduleBuffer(buffer, at: nil, options: [])
        if !player.isPlaying { player.play() }
    }

    static func words(_ cue: Cue, from: String) -> String {
        switch cue {
        case .message:
            let who = from.trimmingCharacters(in: .whitespaces).isEmpty ? String(localized: "cue_somebody") : from
            return String(format: String(localized: "cue_message"), who)
        case .connectLost: return String(localized: "cue_connect_lost")
        case .connectBack: return String(localized: "cue_connect_back")
        }
    }

    private func buffer(_ cue: Cue) -> AVAudioPCMBuffer? {
        if let kept = made[cue] { return kept }
        guard let format else { return nil }
        let pcm = cueSound(cue: cue)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)),
              let samples = buffer.floatChannelData?[0] else { return nil }
        for (i, s) in pcm.enumerated() { samples[i] = Float(s) / 32768 }
        buffer.frameLength = AVAudioFrameCount(pcm.count)
        made[cue] = buffer
        return buffer
    }

    private func prepare() -> Bool {
        if ready { return true }
        guard let format else { return false }
        do {
            try AVAudioSession.sharedInstance().setCategory(.ambient, options: [.mixWithOthers])
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            try engine.start()
            ready = true
        } catch {
            ready = false
        }
        return ready
    }
}
