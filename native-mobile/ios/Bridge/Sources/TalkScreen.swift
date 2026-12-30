import SwiftUI

/// The reactions offered in one tap.
private let quick = ["👍", "❤️", "😂", "🎉", "😮", "😢"]

struct TalkScreen: View {
    let place: Place
    let title: String
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @State private var words = ""
    @State private var answering: MessageRow?
    @State private var editing: MessageRow?
    @State private var beginning = false
    @State private var comparing = false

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
                        MessageLine(m: m, place: place)
                            .listRowSeparator(.hidden)
                            .contextMenu { menu(m) }
                            .id(m.id)
                    }
                }
                .listStyle(.plain)
                .onChange(of: talk?.messages.last?.id) { _, last in
                    if let last { withAnimation { reader.scrollTo(last, anchor: .bottom) } }
                }
            }
            if let problem = session.problem ?? talk?.trouble.map(Problem.init) {
                Text(problem.text).foregroundStyle(palette.bad).font(.footnote).padding(.horizontal)
            }
            if sealed {
                SealedFoot(place: place, standing: talk?.standing) { composer }
            } else {
                composer
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { lock }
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
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette

    var body: some View {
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
                if let a = m.attached { Text("📎 \(a.name)").font(.caption).foregroundStyle(palette.mention) }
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
