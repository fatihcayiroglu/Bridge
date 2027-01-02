import SwiftUI

/// The posts of a forum channel (A7), pinned ones first; a post is opened as a thread, and a new one begun with a
/// title and, where wanted, a first message. The forum shows moderation controls only with the server's permission.
struct ForumScreen: View {
    let channelId: String
    let name: String
    let open: (Route) -> Void
    @EnvironmentObject private var session: Session
    @State private var posts: [PostRow]?
    @State private var loaded = false
    @State private var writing = false
    @State private var busy = false
    @State private var title = ""
    @State private var text = ""

    private func reload() async {
        let next = await session.forum(channelId)
        guard !Task.isCancelled else { return }
        posts = next
        loaded = true
    }

    private func manage(_ action: @escaping () async -> Bool) {
        guard !busy, !writing else { return }
        busy = true
        Task {
            defer { busy = false }
            if await action() { await reload() }
        }
    }

    var body: some View {
        List {
            if let problem = session.problem {
                Text(problem.text).foregroundStyle(.red)
            }
            if !loaded {
                Text(String(localized: "loading"))
            } else if posts == nil {
                Text(String(localized: "forum_load_failed"))
                Button(String(localized: "retry")) { manage { true } }.disabled(busy)
            } else if let posts, posts.isEmpty {
                Text(String(localized: "forum_empty")).foregroundStyle(.secondary)
            }
            ForEach(posts ?? [], id: \.threadId) { post in
                VStack(alignment: .leading, spacing: 8) {
                    NavigationLink(value: Route.post(threadId: post.threadId, name: post.title)) {
                        PostLine(post: post)
                    }
                    .disabled(busy)
                    if post.canManage {
                        HStack {
                            Button(post.pinned ? String(localized: "unpin") : String(localized: "pin")) {
                                manage { await session.setPostPinned(post.threadId, !post.pinned) }
                            }
                            Button(post.locked ? String(localized: "forum_unlock") : String(localized: "forum_lock")) {
                                manage { await session.setPostLocked(post.threadId, !post.locked) }
                            }
                        }
                        .buttonStyle(.borderless)
                        .disabled(busy)
                    }
                }
            }
        }
        .navigationTitle("💬 " + name)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { writing = true } label: {
                    Image(systemName: "square.and.pencil").accessibilityLabel(String(localized: "forum_new_post"))
                }
                .disabled(busy)
            }
        }
        .sheet(isPresented: $writing) {
            NavigationStack {
                Form {
                    TextField(String(localized: "forum_post_title"), text: $title)
                    TextField(String(localized: "forum_first_message"), text: $text, axis: .vertical).lineLimit(3...8)
                }
                .navigationTitle(String(localized: "forum_new_post"))
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(String(localized: "close")) { writing = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(String(localized: "forum_create_post")) {
                            Task {
                                if let made = await session.newPost(channelId, title, text) {
                                    writing = false
                                    title = ""
                                    text = ""
                                    posts = await session.forum(channelId)
                                    open(.post(threadId: made.threadId, name: made.title))
                                }
                            }
                        }
                        .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
        }
        .task(id: channelId) { await reload() }
    }
}

private struct PostLine: View {
    let post: PostRow

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(post.title).font(.headline)
            let marks = [post.pinned ? String(localized: "forum_pinned") : nil, post.locked ? String(localized: "forum_locked") : nil]
                .compactMap { $0 } + post.tags
            if !marks.isEmpty {
                Text(marks.joined(separator: " · ")).font(.caption).foregroundStyle(.tint)
            }
            if !post.start.isEmpty {
                Text(post.start).lineLimit(2)
            }
            HStack(spacing: 4) {
                Text(String(format: String(localized: "reply_count"), String(post.answers)))
                Text("·")
                Text(Date(timeIntervalSince1970: post.last / 1000), style: .relative)
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }
}

/// A thread (A7): the answers to a message, begun on first use, or a forum post. What is written in it is read oldest
/// first and answered; a locked thread is only read.
struct ThreadScreen: View {
    let threadId: String?
    let messageId: String?
    let name: String
    @EnvironmentObject private var session: Session
    @State private var thread: ThreadView?
    @State private var loaded = false
    @State private var words = ""

    /// The answers to a message are named for where they were said; a post by its own title.
    private var shownName: String {
        if messageId != nil { return String(localized: "thread_title") + " · " + name }
        if let title = thread?.title, !title.isEmpty { return title }
        return name
    }

    var body: some View {
        VStack(spacing: 0) {
            List {
                if let problem = session.problem {
                    Text(problem.text).foregroundStyle(.red)
                }
                if !loaded { Text(String(localized: "loading")) }
                ForEach(thread?.rows ?? [], id: \.id) { row in
                    AnswerLine(row: row).listRowSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            if let thread {
                if thread.locked {
                    Text(String(localized: "forum_locked")).foregroundStyle(.secondary).padding()
                } else {
                    HStack {
                        TextField(String(localized: "reply_in_thread"), text: $words, axis: .vertical).lineLimit(1...5)
                            .textFieldStyle(.roundedBorder)
                        Button(String(localized: "send")) {
                            let said = words
                            Task {
                                if let next = await session.answerIn(thread.threadId, said) {
                                    self.thread = next
                                    words = ""
                                }
                            }
                        }
                        .disabled(words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .padding(8)
                }
            }
        }
        .navigationTitle(shownName)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            session.problem = nil
            if let messageId {
                thread = await session.answersTo(messageId)
            } else if let threadId {
                thread = await session.thread(threadId)
            }
            loaded = true
        }
    }
}

private struct AnswerLine: View {
    let row: MessageRow

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            FaceView(face: row.face, size: 32)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(row.author).font(.subheadline.bold())
                    Text(Date(timeIntervalSince1970: row.at / 1000), style: .time).font(.caption).foregroundStyle(.secondary)
                }
                if !row.words.isEmpty { Text(row.words).textSelection(.enabled) }
                if let a = row.attached { AttachmentView(a: a) }
            }
            .accessibilityElement(children: .combine)
        }
    }
}
