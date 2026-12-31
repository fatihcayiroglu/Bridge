import PhotosUI
import SwiftUI
import UIKit

/// As many as a message may carry; the core refuses more.
let picturesAtMost = 10

/// Pictures for a channel (S8): one taken now with the camera, or up to ten chosen from the photos. The picker shows
/// the photos without this app reading the library; only what the person chose comes here.
struct PictureButton: View {
    let onPictures: ([Picture]) -> Void
    let onUnreadable: () -> Void
    @State private var chosen: [PhotosPickerItem] = []
    @State private var choosing = false
    @State private var taking = false

    var body: some View {
        Menu {
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button(String(localized: "picture_take")) { taking = true }
            }
            Button(String(localized: "pictures_choose")) { choosing = true }
        } label: {
            Image(systemName: "plus.circle")
                .accessibilityLabel(String(localized: "pictures_choose"))
        }
        .photosPicker(isPresented: $choosing, selection: $chosen, maxSelectionCount: picturesAtMost, matching: .images)
        .onChange(of: chosen) { _, items in
            guard !items.isEmpty else { return }
            chosen = []
            Task {
                var pictures: [Picture] = []
                for (at, item) in items.prefix(picturesAtMost).enumerated() {
                    guard let data = try? await item.loadTransferable(type: Data.self),
                          let picture = pictureToSend(data, name: "picture-\(at + 1)")
                    else {
                        onUnreadable()
                        return
                    }
                    pictures.append(picture)
                }
                onPictures(pictures)
            }
        }
        .fullScreenCover(isPresented: $taking) {
            CameraView { image in
                taking = false
                guard let image else { return }
                if let data = image.jpegData(compressionQuality: 0.9) {
                    onPictures([Picture(name: "camera.jpg", kind: "image/jpeg", bytes: data)])
                } else {
                    onUnreadable()
                }
            }
            .ignoresSafeArea()
        }
    }
}

/// The picture as it is sent: a JPEG or PNG as it is, any other kind (HEIC from the camera roll) as a JPEG made from it.
func pictureToSend(_ data: Data, name: String) -> Picture? {
    let bytes = [UInt8](data.prefix(8))
    if bytes.starts(with: [0xFF, 0xD8, 0xFF]) {
        return Picture(name: "\(name).jpg", kind: "image/jpeg", bytes: data)
    }
    if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47]) {
        return Picture(name: "\(name).png", kind: "image/png", bytes: data)
    }
    guard let jpeg = UIImage(data: data)?.jpegData(compressionQuality: 0.9) else { return nil }
    return Picture(name: "\(name).jpg", kind: "image/jpeg", bytes: jpeg)
}

/// The system's camera, for one picture.
private struct CameraView: UIViewControllerRepresentable {
    let done: (UIImage?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    @MainActor
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void

        init(done: @escaping (UIImage?) -> Void) { self.done = done }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            done(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            done(nil)
        }
    }
}
