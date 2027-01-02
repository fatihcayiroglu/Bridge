// Written by native-mobile/tools/colours.mjs from prototypes/gpui-client/app/src/theme.rs. Do not edit.
import SwiftUI

struct Palette: Equatable {
    let ground: Color
    let panel: Color
    let raised: Color
    let field: Color
    let line: Color
    let edge: Color
    let text: Color
    let strong: Color
    let muted: Color
    let bad: Color
    let good: Color
    let warn: Color
    let chosen: Color
    let marked: Color
    let chosenEdge: Color
    let mention: Color
    let live: Color
    let badge: Color
    let onBadge: Color
    let bubble: Color
    let ownBubble: Color

    static let light = Palette(
        ground: Color(rgb: 0xffffff),
        panel: Color(rgb: 0xf3f5fa),
        raised: Color(rgb: 0xeef1f8),
        field: Color(rgb: 0xffffff),
        line: Color(rgb: 0xdde2ee),
        edge: Color(rgb: 0xb4bcd2),
        text: Color(rgb: 0x1a1d2e),
        strong: Color(rgb: 0x0b0d17),
        muted: Color(rgb: 0x565d80),
        bad: Color(rgb: 0xb3202f),
        good: Color(rgb: 0x126448),
        warn: Color(rgb: 0x7a4d00),
        chosen: Color(rgb: 0xc2dcfa),
        marked: Color(rgb: 0xd6e6fb),
        chosenEdge: Color(rgb: 0x1c69c4),
        mention: Color(rgb: 0x14509c),
        live: Color(rgb: 0x1b8347),
        badge: Color(rgb: 0xc93237),
        onBadge: Color(rgb: 0xffffff),
        bubble: Color(rgb: 0xeef1f8),
        ownBubble: Color(rgb: 0xd6e6fb)
    )
    static let dark = Palette(
        ground: Color(rgb: 0x1a1d2a),
        panel: Color(rgb: 0x141722),
        raised: Color(rgb: 0x242838),
        field: Color(rgb: 0x0f121b),
        line: Color(rgb: 0x262b3c),
        edge: Color(rgb: 0x3b4160),
        text: Color(rgb: 0xdde2ee),
        strong: Color(rgb: 0xf5f7fd),
        muted: Color(rgb: 0xa2aac0),
        bad: Color(rgb: 0xff9297),
        good: Color(rgb: 0x4ade80),
        warn: Color(rgb: 0xf0b232),
        chosen: Color(rgb: 0x1d5aa6),
        marked: Color(rgb: 0x233a5e),
        chosenEdge: Color(rgb: 0x5aa9f7),
        mention: Color(rgb: 0xb9d8fc),
        live: Color(rgb: 0x23a55a),
        badge: Color(rgb: 0xc93237),
        onBadge: Color(rgb: 0xffffff),
        bubble: Color(rgb: 0x242838),
        ownBubble: Color(rgb: 0x233a5e)
    )
    static let midnight = Palette(
        ground: Color(rgb: 0x10142a),
        panel: Color(rgb: 0x0c0f20),
        raised: Color(rgb: 0x161a32),
        field: Color(rgb: 0x060814),
        line: Color(rgb: 0x060814),
        edge: Color(rgb: 0x343b6b),
        text: Color(rgb: 0xe0e4ff),
        strong: Color(rgb: 0xf4f6ff),
        muted: Color(rgb: 0x959cc6),
        bad: Color(rgb: 0xff9297),
        good: Color(rgb: 0x4ade80),
        warn: Color(rgb: 0xf0b232),
        chosen: Color(rgb: 0x1d5aa6),
        marked: Color(rgb: 0x233a5e),
        chosenEdge: Color(rgb: 0x5aa9f7),
        mention: Color(rgb: 0xb9d8fc),
        live: Color(rgb: 0x23a55a),
        badge: Color(rgb: 0xc93237),
        onBadge: Color(rgb: 0xffffff),
        bubble: Color(rgb: 0x161a32),
        ownBubble: Color(rgb: 0x233a5e)
    )
    static let aurora = Palette(
        ground: Color(rgb: 0x0f2420),
        panel: Color(rgb: 0x0a1a16),
        raised: Color(rgb: 0x152e28),
        field: Color(rgb: 0x07110f),
        line: Color(rgb: 0x07110f),
        edge: Color(rgb: 0x2d5550),
        text: Color(rgb: 0xd8f5ef),
        strong: Color(rgb: 0xf0fffb),
        muted: Color(rgb: 0x7fbcae),
        bad: Color(rgb: 0xff9297),
        good: Color(rgb: 0x4ade80),
        warn: Color(rgb: 0xf0b232),
        chosen: Color(rgb: 0x1d5aa6),
        marked: Color(rgb: 0x233a5e),
        chosenEdge: Color(rgb: 0x5aa9f7),
        mention: Color(rgb: 0xb9d8fc),
        live: Color(rgb: 0x23a55a),
        badge: Color(rgb: 0xc93237),
        onBadge: Color(rgb: 0xffffff),
        bubble: Color(rgb: 0x152e28),
        ownBubble: Color(rgb: 0x233a5e)
    )
    static let amoled = Palette(
        ground: Color(rgb: 0x000000),
        panel: Color(rgb: 0x0d1018),
        raised: Color(rgb: 0x121520),
        field: Color(rgb: 0x080a10),
        line: Color(rgb: 0x1e2338),
        edge: Color(rgb: 0x2c334e),
        text: Color(rgb: 0xf0f2ff),
        strong: Color(rgb: 0xffffff),
        muted: Color(rgb: 0x8f97ae),
        bad: Color(rgb: 0xff9297),
        good: Color(rgb: 0x4ade80),
        warn: Color(rgb: 0xf0b232),
        chosen: Color(rgb: 0x1d5aa6),
        marked: Color(rgb: 0x233a5e),
        chosenEdge: Color(rgb: 0x5aa9f7),
        mention: Color(rgb: 0xb9d8fc),
        live: Color(rgb: 0x23a55a),
        badge: Color(rgb: 0xc93237),
        onBadge: Color(rgb: 0xffffff),
        bubble: Color(rgb: 0x121520),
        ownBubble: Color(rgb: 0x233a5e)
    )
    static let contrast = Palette(
        ground: Color(rgb: 0x000000),
        panel: Color(rgb: 0x000000),
        raised: Color(rgb: 0x0d0d0d),
        field: Color(rgb: 0x000000),
        line: Color(rgb: 0x8a8a8a),
        edge: Color(rgb: 0xb8b8b8),
        text: Color(rgb: 0xffffff),
        strong: Color(rgb: 0xffffff),
        muted: Color(rgb: 0xd6d6d6),
        bad: Color(rgb: 0xffb3b6),
        good: Color(rgb: 0x4ade80),
        warn: Color(rgb: 0xf0b232),
        chosen: Color(rgb: 0x1d5aa6),
        marked: Color(rgb: 0x233a5e),
        chosenEdge: Color(rgb: 0x5aa9f7),
        mention: Color(rgb: 0xb9d8fc),
        live: Color(rgb: 0x23a55a),
        badge: Color(rgb: 0xc93237),
        onBadge: Color(rgb: 0xffffff),
        bubble: Color(rgb: 0x0d0d0d),
        ownBubble: Color(rgb: 0x233a5e)
    )
}

extension Color {
    init(rgb: UInt32) {
        self.init(red: Double((rgb >> 16) & 0xff) / 255, green: Double((rgb >> 8) & 0xff) / 255, blue: Double(rgb & 0xff) / 255)
    }
}
