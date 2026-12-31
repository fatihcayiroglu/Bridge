import AVFoundation
import SwiftUI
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
        // In the quiet hours the words are still said to VoiceOver; only the sound waits.
        if QuietHours.now() { return }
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

/// The quiet hours of this phone (A10), kept on it only, as the web keeps its own: no message sounds between `from` and
/// `until`, minutes of the day in local time; past midnight it goes on into the next day (the core's rule, quietNow).
enum QuietHours {
    private static var defaults: UserDefaults { .standard }

    static var on: Bool {
        get { defaults.bool(forKey: "bridge.quiet.on") }
        set { defaults.set(newValue, forKey: "bridge.quiet.on") }
    }

    static var from: Int {
        get { defaults.object(forKey: "bridge.quiet.from") as? Int ?? 22 * 60 }
        set { defaults.set(newValue, forKey: "bridge.quiet.from") }
    }

    static var until: Int {
        get { defaults.object(forKey: "bridge.quiet.until") as? Int ?? 8 * 60 }
        set { defaults.set(newValue, forKey: "bridge.quiet.until") }
    }

    static func now(_ date: Date = Date()) -> Bool {
        guard on else { return false }
        let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
        let minute = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        return quietNow(fromMinute: UInt32(from), untilMinute: UInt32(until), nowMinute: UInt32(minute))
    }
}

/// The quiet hours in the settings: on or off, and from when until when.
struct QuietHoursRows: View {
    @State private var on = QuietHours.on
    @State private var from = QuietHours.from
    @State private var until = QuietHours.until

    var body: some View {
        Toggle(String(localized: "quiet_hours"), isOn: $on)
            .onChange(of: on) { _, value in QuietHours.on = value }
        if on {
            DatePicker(String(format: String(localized: "quiet_from"), "").trimmingCharacters(in: .whitespaces), selection: time($from, store: { QuietHours.from = $0 }), displayedComponents: .hourAndMinute)
            DatePicker(String(format: String(localized: "quiet_until"), "").trimmingCharacters(in: .whitespaces), selection: time($until, store: { QuietHours.until = $0 }), displayedComponents: .hourAndMinute)
            Text(String(localized: "quiet_about")).font(.footnote).foregroundStyle(.secondary)
        }
    }

    /// A minute of the day as a time today, and back.
    private func time(_ minutes: Binding<Int>, store: @escaping (Int) -> Void) -> Binding<Date> {
        Binding(
            get: {
                Calendar.current.date(bySettingHour: minutes.wrappedValue / 60, minute: minutes.wrappedValue % 60, second: 0, of: Date()) ?? Date()
            },
            set: { date in
                let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
                let value = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
                minutes.wrappedValue = value
                store(value)
            }
        )
    }
}
