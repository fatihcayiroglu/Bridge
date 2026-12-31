import QuickLook
import SwiftUI
import UIKit

/// What a message carries (A5): a picture is drawn in the conversation, any other file opens in the system's preview,
/// from where it can be shared or saved. The bytes come from the core, which fetches only this server's own uploads
/// with the sign-in.
struct AttachmentView: View {
    let a: Attached
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @State private var drawn: UIImage?
    @State private var failed = false
    @State private var previewed: URL?
    @State private var unavailable = false

    var body: some View {
        Group {
            if a.picture, let drawn {
                Button(action: open) {
                    Image(uiImage: drawn)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: 280, maxHeight: 280, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(a.name)
                .accessibilityHint(String(localized: "file_open"))
            } else if a.picture && !failed {
                Text("📎 \(a.name)").font(.caption).foregroundStyle(palette.muted)
            } else {
                Button(action: open) {
                    Text("📎 \(a.name)").font(.caption).foregroundStyle(palette.mention)
                }
                .buttonStyle(.plain)
                .accessibilityHint(String(localized: "file_open"))
            }
        }
        .task(id: a.url) {
            guard a.picture, drawn == nil else { return }
            if let kept = OpenedFiles.cached(a.url) {
                drawn = kept
                return
            }
            guard let file = await session.openAttachment(a, quiet: true), file.picture,
                  let image = await OpenedFiles.decode(file.bytes)
            else {
                failed = true
                return
            }
            OpenedFiles.keep(a.url, image)
            drawn = image
        }
        .quickLookPreview($previewed)
        .alert(String(localized: "file_unavailable"), isPresented: $unavailable) {
            Button(String(localized: "close"), role: .cancel) {}
        }
    }

    private func open() {
        Task {
            guard let file = await session.openAttachment(a) else { return }
            if let url = OpenedFiles.write(file) {
                previewed = url
            } else {
                unavailable = true
            }
        }
    }
}

@MainActor
enum OpenedFiles {
    /// The longest side a picture is decoded to for the conversation; it is shown at most 280 points wide.
    private static let side: CGFloat = 1024
    private static let pictures: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 32
        return cache
    }()

    static func cached(_ url: String) -> UIImage? { pictures.object(forKey: url as NSString) }

    static func keep(_ url: String, _ image: UIImage) { pictures.setObject(image, forKey: url as NSString) }

    /// Decoded no larger than needed, so that a large photo costs the phone no more memory than a small one.
    static func decode(_ bytes: Data) async -> UIImage? {
        guard let image = UIImage(data: bytes) else { return nil }
        let longest = max(image.size.width, image.size.height)
        guard longest > side else { return image }
        return await image.byPreparingThumbnail(ofSize: CGSize(
            width: image.size.width * side / longest,
            height: image.size.height * side / longest
        ))
    }

    /// Written to this app's own temporary folder for the preview; the one before it is let go first.
    static func write(_ file: FileBytes) -> URL? {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("opened", isDirectory: true)
        try? FileManager.default.removeItem(at: dir)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appendingPathComponent(file.name, isDirectory: false)
            try file.bytes.write(to: url, options: [.atomic, .completeFileProtection])
            return url
        } catch {
            return nil
        }
    }
}
