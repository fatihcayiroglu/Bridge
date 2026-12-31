import SwiftUI

/// The pages and tasks of a channel (A7): the pages are read, the tasks are added and ticked off. Writing pages stays
/// on the web and the desktop.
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
                            NavigationLink(head.title) { PageReader(channelId: channelId, id: head.id, title: head.title) }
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
    @EnvironmentObject private var session: Session
    @State private var page: PageView?

    var body: some View {
        ScrollView {
            Text(page?.text ?? String(localized: "loading"))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
                .textSelection(.enabled)
        }
        .navigationTitle(page?.title ?? title)
        .task(id: id) { page = await session.page(channelId, id) }
    }
}
