import SwiftUI

/// The reactions offered in one tap.
private let quick = ["👍", "❤️", "😂", "🎉", "😮", "😢"]

struct TalkScreen: View {
    let place: Place
    let title: String
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    /// The system's Reduce Motion: a new message is then jumped to, not slid to.
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// This channel's own rule of notices as read: "server", "every", "mentions" or "silent"; nil until read.
    @State private var rule: String?
    @State private var words = ""
    @State private var answering: MessageRow?
    @State private var editing: MessageRow?
    @State private var beginning = false
    @State private var comparing = false
    @State private var showingPinned = false
    @State private var showingPolls = false
    @State private var showingNotes = false
    /// The message whose answers are open.
    @State private var answersOf: String?
    @State private var notice: String?

    private var talk: TalkView? { session.talks[place.key] }
    private var sealed: Bool { talk?.sealed == true }
    private var sealedHere: Bool { sealed && talk?.standing == .active }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { reader in
                List {
                    if let talk, talk.older {
                        Button(String(localized: talk.loading ? "loading" : "older")) {
                            Task { await session.loadOlder(place) }
                        }
                        .disabled(talk.loading)
                        .onAppear { if !talk.loading { Task { await session.loadOlder(place) } } }
                    } else if let talk, talk.loaded, talk.messages.isEmpty {
                        Text(String(localized: "no_messages")).foregroundStyle(.secondary)
                    }
                    ForEach(talk?.messages ?? [], id: \.id) { m in
                        MessageLine(m: m, place: place, openAnswers: isChannel && m.answers > 0 ? { answersOf = m.id } : nil)
                            .listRowSeparator(.hidden)
                            .contextMenu { menu(m) }
                            .id(m.id)
                    }
                }
                .listStyle(.plain)
                .onChange(of: talk?.messages.last?.id) { _, last in
                    if let last {
                        if reduceMotion {
                            reader.scrollTo(last, anchor: .bottom)
                        } else {
                            withAnimation { reader.scrollTo(last, anchor: .bottom) }
                        }
                    }
                }
            }
            if let notice {
                Text(notice).foregroundStyle(.secondary).font(.footnote).padding(.horizontal)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            if talk?.kept == true {
                // The server cannot be reached: this phone's own copy, as it was when last read here (kept.rs).
                Text(String(localized: "talk_kept")).foregroundStyle(.secondary).font(.footnote).padding(.horizontal)
            } else if let problem = session.problem ?? talk?.trouble.map(Problem.init) {
                Text(problem.text).foregroundStyle(palette.bad).font(.footnote).padding(.horizontal)
            }
            if sealed {
                SealedFoot(place: place, standing: talk?.standing) { composer }
            } else {
                composer
            }
        }
        .navigationTitle(title)
        .navigationDestination(item: $answersOf) { id in
            ThreadScreen(threadId: nil, messageId: id, name: title)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { lock }
        .toolbar { pins }
        .toolbar { ringing }
        .toolbar { channelNotices }
        .sheet(isPresented: $showingPinned) {
            if case .channel(let serverId, let channelId) = place {
                PinnedSheet(serverId: serverId, channelId: channelId)
            }
        }
        .sheet(isPresented: $beginning) { BeginSealedSheet(place: place) }
        .sheet(isPresented: $comparing) { SafetyCodeSheet(place: place, name: title) }
        .safeAreaInset(edge: .top) { LinkLine(link: session.link) }
        .task(id: place.key) {
            session.problem = nil
            await session.openTalk(place)
        }
        .onDisappear { Task { await session.leaveTalk() } }
    }

    /// Encryption is for conversations between people, never for a server's channels (ADR-0016).
    @ToolbarContentBuilder
    private var lock: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            if case .channel = place {
                EmptyView()
            } else if talk?.loaded == true, !sealed {
                Button { beginning = true } label: {
                    Image(systemName: "lock.open").accessibilityLabel(String(localized: "sealed_begin"))
                }
            } else if sealedHere, case .direct = place {
                Button { comparing = true } label: {
                    Image(systemName: "lock.fill").accessibilityLabel(String(localized: "sealed_title"))
                }
            }
        }
    }

    /// A channel's own rule of notices, or its server's (A10); the server keeps it for every device of the person.
    private var channelNotices: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            if case .channel(let serverId, let channelId) = place {
                Menu {
                    Picker(String(localized: "notices_channel"), selection: Binding(
                        get: { rule ?? "server" },
                        set: { chosen in
                            let notices: Notices? = switch chosen {
                            case "every": .every
                            case "mentions": .onlyMentions
                            case "silent": .silent
                            default: nil
                            }
                            Task { if await session.setChannelNotices(channelId, notices) { rule = chosen } }
                        }
                    )) {
                        Text(String(localized: "notices_as_server")).tag("server")
                        Text(String(localized: "notices_every")).tag("every")
                        Text(String(localized: "notices_mentions")).tag("mentions")
                        Text(String(localized: "notices_silent")).tag("silent")
                    }
                } label: {
                    Image(systemName: "bell").accessibilityLabel(String(localized: "notices_channel"))
                }
                .disabled(rule == nil)
                .task(id: channelId) {
                    let read = await session.channelNotices(serverId, channelId)
                    guard read.known else { return }
                    rule = switch read.notices {
                    case .every?: "every"
                    case .onlyMentions?: "mentions"
                    case .silent?: "silent"
                    case nil: "server"
                    }
                }
            }
        }
    }

    /// A call to the person of a direct conversation, with sound, or with pictures too (ring.rs).
    @ToolbarContentBuilder
    private var ringing: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            if case .direct(_, let userId) = place, session.ring == nil {
                Button {
                    Task { await session.ringPerson(userId: userId, name: title) }
                } label: {
                    Image(systemName: "phone")
                        .accessibilityLabel(String(format: String(localized: "ring_start"), title))
                }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            if case .direct(_, let userId) = place, session.ring == nil {
                Button {
                    Task { await session.ringPerson(userId: userId, name: title, video: true) }
                } label: {
                    Image(systemName: "video")
                        .accessibilityLabel(String(format: String(localized: "ring_start_video"), title))
                }
            }
        }
    }

    @ToolbarContentBuilder
    private var pins: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            if isChannel {
                Button { showingPinned = true } label: {
                    Image(systemName: "pin").accessibilityLabel(String(localized: "pinned_messages"))
                }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            if case .channel(_, let channelId) = place {
                Button { showingPolls = true } label: {
                    Image(systemName: "chart.bar").accessibilityLabel(String(localized: "polls"))
                }
                .sheet(isPresented: $showingPolls) { PollsSheet(channelId: channelId) }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            if case .channel(_, let channelId) = place {
                Button { showingNotes = true } label: {
                    Image(systemName: "checklist").accessibilityLabel(String(localized: "notes_tasks"))
                }
                .sheet(isPresented: $showingNotes) { NotesSheet(channelId: channelId) }
            }
        }
    }

    private var isChannel: Bool {
        if case .channel = place { return true }
        return false
    }

    @ViewBuilder
    private func menu(_ m: MessageRow) -> some View {
        // Reactions and replies are not carried inside an encrypted conversation yet; they are not offered there.
        if !sealed {
            ForEach(quick, id: \.self) { emoji in
                Button(emoji) { Task { await session.react(place, m.id, emoji) } }
            }
            Button(String(localized: "reply")) { answering = m; editing = nil }
        }
        if m.line == .message {
            Button(String(localized: "copy_text")) { UIPasteboard.general.string = m.words }
        }
        // The words go on to another app only when this person picks it in the system's own sheet.
        if m.line == .message, !m.words.isEmpty {
            ShareLink(item: m.words) { Label(String(localized: "share_out"), systemImage: "square.and.arrow.up") }
            ForEach(messageLinks(words: m.words), id: \.self) { link in
                if let destination = URL(string: link) {
                    Button {
                        openURL(destination) { accepted in
                            if !accepted { notice = String(localized: "world_err_failed") }
                        }
                    } label: {
                        Label { Text(verbatim: link) } icon: { Image(systemName: "arrow.up.right.square") }
                    }
                }
            }
        }
        // An encrypted message is not kept by the server in words it can read, so it is not saved there.
        if !sealed, m.delivery == .sent, m.line == .message {
            Button(String(localized: "save_for_later")) {
                Task {
                    switch await session.save(place, m.id) {
                    case true?: notice = String(localized: "saved_added")
                    case false?: notice = String(localized: "saved_already")
                    case nil: notice = nil
                    }
                }
            }
        }
        if isChannel, m.delivery == .sent, m.line == .message {
            Button(String(localized: "reply_in_thread")) { answersOf = m.id }
        }
        if case .channel(let serverId, let channelId) = place, m.delivery == .sent {
            Button(String(localized: "pin")) {
                Task { await session.pin(serverId: serverId, channelId: channelId, id: m.id, pinned: true) }
            }
        }
        if m.mine, m.delivery == .sent, m.line == .message, isChannel || sealedHere {
            Button(String(localized: "edit")) { editing = m; answering = nil; words = m.words }
            Button(String(localized: "delete"), role: .destructive) { Task { await session.delete(place, m.id) } }
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 4) {
            if editing != nil || answering != nil {
                HStack {
                    Text(editing != nil ? String(localized: "edit") : "\(String(localized: "replying")): \(answering?.author ?? "")")
                        .font(.caption)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        answering = nil
                        editing = nil
                        words = ""
                    } label: {
                        Image(systemName: "xmark")
                            .accessibilityLabel(String(localized: editing != nil ? "cancel" : "cancel_reply"))
                    }
                }
            }
            HStack(alignment: .bottom) {
                // Pictures go to channels; not with an answer or an edit, which carry words only.
                if case .channel = place, !sealed, editing == nil, answering == nil {
                    PictureButton { pictures in
                        let text = words
                        Task {
                            notice = String(localized: "pictures_sending")
                            let done = await session.sendPictures(place, pictures, words: text)
                            notice = nil
                            if done { words = "" }
                        }
                    } onUnreadable: {
                        notice = String(localized: "picture_unreadable")
                    }
                }
                TextField(String(localized: sealed ? "sealed_write" : "composer"), text: $words, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.roundedBorder)
                Button {
                    let text = words
                    let edit = editing
                    let answer = answering?.id
                    Task {
                        let done: Bool
                        if let edit {
                            done = await session.edit(place, edit.id, text)
                        } else {
                            done = await session.send(place, text, answers: answer)
                        }
                        if done {
                            words = ""
                            answering = nil
                            editing = nil
                        }
                    }
                } label: {
                    Image(systemName: "paperplane.fill")
                        .accessibilityLabel(String(localized: editing != nil ? "save" : "send"))
                }
                .disabled(words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(8)
    }
}

private struct MessageLine: View {
    let m: MessageRow
    let place: Place
    /// Opens the answers to this message, where it has some.
    var openAnswers: (() -> Void)?
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .top, spacing: 10) {
                if m.first { FaceView(face: m.face, size: 36) } else { Color.clear.frame(width: 36, height: 1) }
                VStack(alignment: .leading, spacing: 2) {
                    if m.first {
                        HStack {
                            Text(m.author).font(.subheadline.bold()).foregroundStyle(palette.strong)
                            Text(Date(timeIntervalSince1970: m.at / 1000), style: .time).font(.caption).foregroundStyle(palette.muted)
                        }
                    }
                    if let q = m.quote {
                        Text("\(q.name): \(q.words)")
                            .font(.caption)
                            .lineLimit(2)
                            .foregroundStyle(palette.muted)
                            .padding(6)
                            .background(palette.raised, in: RoundedRectangle(cornerRadius: 6))
                    }
                    switch m.line {
                    case .deleted:
                        Text(String(localized: "message_deleted")).font(.footnote).foregroundStyle(palette.muted)
                    case .unreadable:
                        Text(String(localized: "sealed_unreadable")).font(.footnote).foregroundStyle(palette.warn)
                    case .message:
                        if !m.words.isEmpty { Text(m.words).foregroundStyle(palette.text).textSelection(.enabled) }
                    }
                    if let a = m.attached { AttachmentView(a: a) }
                    if m.edited { Text(String(localized: "edited")).font(.caption2).foregroundStyle(palette.muted) }
                    delivery
                    if !m.reactions.isEmpty {
                        HStack {
                            ForEach(m.reactions, id: \.emoji) { r in
                                Button("\(r.emoji) \(r.count)") { Task { await session.react(place, m.id, r.emoji) } }
                                    .buttonStyle(.bordered)
                                    .tint(r.mine ? palette.chosenEdge : palette.muted)
                                    .font(.caption)
                            }
                        }
                    }
                }
                .accessibilityElement(children: .combine)
            }
            if let openAnswers {
                Button(String(format: String(localized: "reply_count"), String(m.answers)), action: openAnswers)
                    .font(.caption)
                    .buttonStyle(.borderless)
                    .padding(.leading, 46)
            }
        }
    }

    @ViewBuilder
    private var delivery: some View {
        switch m.delivery {
        case .sent: EmptyView()
        case .sending: Text(String(localized: "sending")).font(.caption2).foregroundStyle(palette.muted)
        case .waiting: Text(String(localized: "waiting_for_line")).font(.caption2).foregroundStyle(palette.warn)
        case .failed(let why):
            HStack {
                Text("\(String(localized: "failed")) \(Problem(why).text)").font(.caption2).foregroundStyle(palette.bad)
                Button(String(localized: "retry")) { Task { await session.sendAgain(place, m.id) } }.font(.caption2)
                Button(String(localized: "discard")) { session.discard(place, m.id) }.font(.caption2)
            }
        }
    }
}

/// The pinned messages of a channel, newest first; each can be unpinned where the server lets this person.
private struct PinnedSheet: View {
    let serverId: String
    let channelId: String
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [MessageRow]?

    var body: some View {
        NavigationStack {
            List {
                if let rows {
                    if rows.isEmpty { Text(String(localized: "pins_empty")).foregroundStyle(.secondary) }
                    ForEach(rows, id: \.id) { m in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(m.author).font(.headline)
                            Text(m.words).lineLimit(4)
                        }
                        .swipeActions {
                            Button(String(localized: "unpin"), role: .destructive) {
                                Task {
                                    if await session.pin(serverId: serverId, channelId: channelId, id: m.id, pinned: false) {
                                        self.rows = await session.pinned(serverId: serverId, channelId: channelId)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    Text(String(localized: "loading")).foregroundStyle(.secondary)
                }
            }
            .navigationTitle(String(localized: "pinned_messages"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { dismiss() }
                }
            }
            .task { rows = await session.pinned(serverId: serverId, channelId: channelId) }
        }
    }
}
