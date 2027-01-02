import SwiftUI
import UIKit

/// The pages and tasks of a channel (A7): the pages are read and written, together with whoever else types in them at
/// the same moment (rust/bridge-mobile/src/page_edit.rs); the tasks are added and ticked off.
struct NotesSheet: View {
    let channelId: String
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var notes: NotesView?
    @State private var loaded = false
    @State private var newTask = ""

    var body: some View {
        NavigationStack {
            List {
                if !loaded {
                    Text(String(localized: "loading"))
                } else if let notes {
                    Section(String(localized: "tasks")) {
                        if notes.tasks.isEmpty {
                            Text(String(localized: "no_tasks")).foregroundStyle(.secondary)
                        }
                        ForEach(notes.tasks, id: \.id) { task in
                            Button {
                                Task {
                                    if let next = await session.tickTask(channelId, task, !task.done) { self.notes = next }
                                }
                            } label: {
                                HStack {
                                    Image(systemName: task.done ? "checkmark.square" : "square")
                                    VStack(alignment: .leading) {
                                        Text(task.title).strikethrough(task.done)
                                        if let due = task.due {
                                            Text(String(localized: "due_date") + ": " + Date(timeIntervalSince1970: due / 1000).formatted(date: .abbreviated, time: .omitted))
                                                .font(.caption)
                                        }
                                    }
                                }
                            }
                            .disabled(!notes.mayWrite)
                            .accessibilityAddTraits(task.done ? .isSelected : [])
                        }
                        if notes.mayWrite {
                            HStack {
                                TextField(String(localized: "task_title"), text: $newTask)
                                Button(String(localized: "task_add")) {
                                    let title = newTask
                                    Task {
                                        if let next = await session.addTask(channelId, title) {
                                            self.notes = next
                                            newTask = ""
                                        }
                                    }
                                }
                                .disabled(newTask.trimmingCharacters(in: .whitespaces).isEmpty)
                            }
                        }
                    }
                    Section(String(localized: "pages")) {
                        if notes.pages.isEmpty {
                            Text(String(localized: "no_pages")).foregroundStyle(.secondary)
                        }
                        ForEach(notes.pages, id: \.id) { head in
                            NavigationLink(head.title) {
                                PageReader(channelId: channelId, id: head.id, title: head.title, mayWrite: notes.mayWrite)
                            }
                        }
                    }
                }
            }
            .navigationTitle(String(localized: "notes_tasks"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { dismiss() }
                }
            }
            .task(id: channelId) {
                notes = await session.notes(channelId)
                loaded = true
            }
        }
    }
}

private struct PageReader: View {
    let channelId: String
    let id: String
    let title: String
    let mayWrite: Bool
    @EnvironmentObject private var session: Session
    @State private var page: PageView?
    @State private var writing = false

    var body: some View {
        ScrollView {
            Text(page?.text ?? String(localized: "loading"))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
                .textSelection(.enabled)
        }
        .navigationTitle(page?.title ?? title)
        .toolbar {
            if mayWrite {
                ToolbarItem(placement: .primaryAction) {
                    Button(String(localized: "edit")) { writing = true }
                }
            }
        }
        .sheet(isPresented: $writing, onDismiss: {
            Task { page = await session.page(channelId, id) }
        }) {
            PageWriter(channelId: channelId, id: id)
        }
        .task(id: id) { page = await session.page(channelId, id) }
    }
}

/// Writing a page: what is typed goes at once (the core sends it a moment later), with where the caret is, so that the
/// others see it; what others type comes in whenever this field is not waiting on a change of its own, and the caret
/// stays next to its letter.
private struct PageWriter: View {
    let channelId: String
    let id: String
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    /// Where the caret is, in UTF-16 units as the core counts them.
    @State private var caret = 0
    @State private var title = "
    /// The text this field and the core last agreed on: what others type is taken in only from there.
    @State private var known: String?
    /// The newest text not yet handed to the core, and whether a hand-over is going on.
    @State private var waiting: String?
    @State private var handing = false
    @State private var unsent = false

    private var status: String {
        switch session.pageEdit?.status {
        case .sending: String(localized: "page_saving")
        case .offline: String(localized: "offline_waiting")
        case .refused: String(localized: "page_refused")
        case .tooLong: String(localized: "page_too_long")
        case .titleTaken: String(localized: "page_title_taken")
        case .gone: String(localized: "page_gone")
        case .error: String(localized: "page_failed")
        default: String(localized: "saved")
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                TextField(String(localized: "page_title"), text: $title)
                    .disabled(session.pageEdit?.mayWrite != true)
                Section {
                    PageTextView(text: $text, caret: $caret)
                        .frame(minHeight: 240)
                        .disabled(session.pageEdit?.mayWrite != true)
                        .accessibilityLabel(String(localized: "page_text"))
                } footer: {
                    VStack(alignment: .leading) {
                        Text(status).accessibilityAddTraits(.updatesFrequently)
                        Text(String(localized: "page_together"))
                        // D10-04-05: where the others writing in this page are, by line and column.
                        let others = session.pageEdit?.others ?? []
                        if !others.isEmpty {
                            Text(String(localized: "page_others_here"))
                            ForEach(Array(others.enumerated()), id: \.offset) { _, other in
                                Text(String(format: String(localized: "page_caret_at"), other.name, String(other.line), String(other.column)))
                            }
                        }
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { Task { await done() } }
                }
            }
            .alert(String(localized: "page_not_sent"), isPresented: $unsent) {
                Button(String(localized: "close")) { dismiss() }
            }
        }
        .task(id: id) {
            guard await session.openPage(channelId, id), let now = session.pageEdit else {
                dismiss()
                return
            }
            text = now.text
            title = now.title
            known = now.text
        }
        .onChange(of: text) { _, next in
            guard known != nil, next != known else { return }
            waiting = next
            Task { await hand() }
        }
        .onChange(of: session.pageEdit?.text) { _, next in
            guard let next, let was = known, text == was, next != was else { return }
            caret = min(Int(session.pageEdit?.caret ?? UInt32(caret)), next.utf16.count)
            text = next
            known = next
        }
    }

    /// Hands the newest text to the core, one change at a time.
    private func hand() async {
        guard !handing else { return }
        handing = true
        while let next = waiting {
            waiting = nil
            guard let now = await session.editPage(next, caret: UInt32(min(caret, next.utf16.count))) else { continue }
            if text == next {
                known = now.text
                if now.text != next {
                    caret = min(Int(now.caret ?? UInt32(now.text.utf16.count)), now.text.utf16.count)
                    text = now.text
                }
            }
        }
        handing = false
    }

    private func done() async {
        let trimmed = title.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty, trimmed != session.pageEdit?.title { await session.retitlePage(trimmed) }
        let left = await session.closePage()
        if let left, left.pending > 0 { unsent = true } else { dismiss() }
    }
}

/// The field a page is written in: a text view that says where its caret is, in UTF-16 units as the core counts them,
/// and puts it back next to its letter when what others type comes in.
private struct PageTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var caret: Int
    @Environment(\.isEnabled) private var enabled

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.font = UIFont.preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.backgroundColor = .clear
        view.accessibilityLabel = String(localized: "page_text")
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        view.isEditable = enabled
        guard view.text != text else { return }
        view.text = text
        let at = max(0, min(caret, (text as NSString).length))
        view.selectedRange = NSRange(location: at, length: 0)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: PageTextView

        init(_ parent: PageTextView) { self.parent = parent }

        func textViewDidChangeSelection(_ view: UITextView) {
            parent.caret = view.selectedRange.location
        }

        func textViewDidChange(_ view: UITextView) {
            parent.caret = view.selectedRange.location
            parent.text = view.text
        }
    }
}
