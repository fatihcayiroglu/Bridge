import PhotosUI
import SwiftUI

/// Initials on a colour; the name beside it is what VoiceOver reads.
struct FaceView: View {
    let face: Face
    var size: CGFloat = 40
    @Environment(\.palette) private var palette

    private var colour: Color {
        guard let hex = face.colour?.dropFirst(), let value = UInt32(hex, radix: 16) else { return palette.chosen }
        return Color(rgb: value)
    }

    var body: some View {
        Text(face.initials)
            .font(.system(size: size * 0.4, weight: .semibold))
            .foregroundStyle(palette.strong)
            .frame(width: size, height: size)
            .background(colour, in: Circle())
            .accessibilityHidden(true)
    }
}

/// Where the line stands, under a title; nothing when all is well.
struct LinkLine: View {
    let link: Link

    var body: some View {
        switch link {
        case .connecting: Text(String(localized: "connecting")).font(.caption)
        case .offline: Text(String(localized: "offline_waiting")).font(.caption)
        case .online, .resting: EmptyView()
        }
    }
}

enum Route: Hashable {
    case server(ServerRow)
    case talk(Place, String)
    /// The 3D world of a voice channel and its games.
    case world(serverId: String, channelId: String, name: String)
    /// A voice channel: its call, and the way into its world.
    case voice(serverId: String, channelId: String, name: String)
    /// A stage channel: who speaks, who listens, and its sound.
    case stage(serverId: String, channelId: String, name: String)
    case settings
    case letIn
    /// Where the account is signed in, and which sessions are the person's devices.
    case devices
    case security
    /// Mentions, replies and direct messages that wait for this account.
    case inbox
    /// The packages of the marketplace: themes, games and community templates.
    case packages
    /// The posts of a forum channel.
    case forum(channelId: String, name: String)
    /// A forum post, opened as a thread.
    case post(threadId: String, name: String)
}

struct HomeView: View {
    let me: Person
    @Binding var look: Look
    @EnvironmentObject private var session: Session
    @State private var path: [Route] = []
    @State private var joining = false
    @State private var invite = ""

    var body: some View {
        TabView {
            NavigationStack(path: $path) {
                List {
                    Button(String(localized: "join_server")) {
                        invite = ""
                        joining = true
                    }
                    ForEach(session.servers, id: \.id) { server in
                        NavigationLink(value: Route.server(server)) {
                            HStack {
                                Label { Text(server.name).fontWeight(server.unread ? .bold : nil) } icon: { FaceView(face: server.face, size: 32) }
                                if server.unread {
                                    Spacer()
                                    Circle()
                                        .fill(Color.accentColor)
                                        .frame(width: 8, height: 8)
                                        .accessibilityLabel(String(localized: "channel_unread"))
                                }
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
                .navigationTitle(String(localized: "servers"))
                // A link shows a place; joining a server by one is still asked.
                .task(id: session.opened) { await follow(session.opened) }
                // The code of an invite, or its link pasted whole; the server says whether it lets in.
                .alert(String(localized: "join_server"), isPresented: $joining) {
                    TextField(String(localized: "invite_field"), text: $invite)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button(String(localized: "join_server")) {
                        let typed = invite
                        Task {
                            if let row = await session.joinByInvite(typed) { path.append(.server(row)) }
                        }
                    }
                    .disabled(invite.trimmingCharacters(in: .whitespaces).isEmpty)
                    Button(String(localized: "cancel"), role: .cancel) {}
                }
                .toolbar { settings }
                .safeAreaInset(edge: .top) { LinkLine(link: session.link) }
                .navigationDestination(for: Route.self, destination: destination)
            }
            .tabItem { Label(String(localized: "servers"), systemImage: "house") }

            NavigationStack {
                List(session.directs, id: \.place.key) { direct in
                    NavigationLink(value: Route.talk(direct.place, direct.name)) {
                        HStack {
                            Label { Text(direct.name) } icon: { FaceView(face: direct.face, size: 32) }
                            Spacer()
                            if direct.unread > 0 {
                                Text(direct.unread > 99 ? "99+" : String(direct.unread))
                                    .font(.caption.bold())
                                    .padding(.horizontal, 6)
                                    .background(.red, in: Capsule())
                                    .foregroundStyle(.white)
                            }
                        }
                    }
                }
                .navigationTitle(String(localized: "direct_messages"))
                .navigationDestination(for: Route.self, destination: destination)
            }
            .tabItem { Label(String(localized: "direct_messages"), systemImage: "envelope") }

            NavigationStack { FriendsScreen() }
                .tabItem { Label(String(localized: "friends"), systemImage: "person.2") }
        }
        // A call between two people shows above every screen: it can ring whatever is open.
        .safeAreaInset(edge: .top) { RingBar() }
        .task(id: me.id) {
            await session.loadHome()
            await reopenLast()
        }
        .refreshable { await session.loadHome() }
    }

    /// The app opens again where it was: the conversation open last, under its server (as the Capacitor app kept the
    /// selection). A link or a tapped notice goes first.
    private func reopenLast() async {
        guard session.opened == nil, path.isEmpty, let link = session.lastPlace(),
              let found = await session.placeOfLink(link),
              session.opened == nil, path.isEmpty else { return }
        if case .channel(let serverId, _) = found.place,
           let row = session.servers.first(where: { $0.id == serverId }) {
            path.append(.server(row))
        }
        path.append(.talk(found.place, found.title))
    }

    private func follow(_ link: Opened?) async {
        guard let link else { return }
        switch link {
        case .invite(let code):
            path = []
            invite = code
            joining = true
        case .server(let serverId):
            await session.loadHome()
            if let row = session.servers.first(where: { $0.id == serverId }) { path.append(.server(row)) }
        case .channel, .direct, .group:
            if let led = await session.placeOfLink(link) { path.append(.talk(led.place, led.title)) }
        }
        session.followed()
    }

    private var settings: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            NavigationLink(value: Route.inbox) {
                Image(systemName: "bell").accessibilityLabel(String(localized: "inbox"))
            }
            NavigationLink(value: Route.settings) {
                Image(systemName: "gearshape").accessibilityLabel(String(localized: "settings"))
            }
        }
    }

    @ViewBuilder
    private func destination(_ route: Route) -> some View {
        switch route {
        case .server(let server): ServerView(server: server)
        case .talk(let place, let title): TalkScreen(place: place, title: title)
        case .world(let serverId, let channelId, let name): WorldView(serverId: serverId, channelId: channelId, name: name)
        case .voice(let serverId, let channelId, let name): VoiceView(serverId: serverId, channelId: channelId, name: name)
        case .stage(let serverId, let channelId, let name): StageScreen(serverId: serverId, channelId: channelId, name: name)
        case .settings: SettingsView(look: $look)
        case .letIn: LetInView()
        case .devices: DevicesView()
        case .security: AccountSecurityView()
        case .inbox: InboxScreen(open: { route in path.append(route) })
        case .packages: PackagesView()
        case .forum(let channelId, let name): ForumScreen(channelId: channelId, name: name, open: { route in path.append(route) })
        case .post(let threadId, let name): ThreadScreen(threadId: threadId, messageId: nil, name: name)
        }
    }
}

struct ServerView: View {
    let server: ServerRow
    @EnvironmentObject private var session: Session
    @State private var words = ""
    /// Nil before a search; what the server found after it.
    @State private var found: [Found]?
    @State private var short = false
    /// Nil until the server said how much it tells this person.
    @State private var notices: Notices?
    @State private var inviteLink: String?
    @State private var renaming = false
    @State private var showingEvents = false
    @State private var showingBots = false
    @State private var newName = ""
    @State private var leaving = false
    @Environment(\.dismiss) private var dismiss

    /// The name as it is now, also after a rename here.
    private var title: String { session.servers.first { $0.id == server.id }?.name ?? server.name }

    var body: some View {
        List {
            if short {
                Text(String(localized: "search_short")).foregroundStyle(.secondary)
            }
            if let found {
                Section(String(localized: "search")) {
                    if found.isEmpty { Text(String(localized: "search_none")).foregroundStyle(.secondary) }
                    ForEach(found, id: \.row.id) { hit in
                        NavigationLink(value: Route.talk(.channel(serverId: server.id, channelId: hit.channelId), "# " + hit.channel)) {
                            VStack(alignment: .leading) {
                                Text(hit.row.words).lineLimit(3)
                                Text("# " + hit.channel + " · " + hit.row.author).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            ForEach(session.channels[server.id] ?? [], id: \.heading) { section in
                Section(section.heading) {
                    ForEach(section.channels, id: \.id) { channel in
                        // Only what can be written to opens, the call and the world of a voice channel, and a stage;
                        // the rest is shown so the list is whole.
                        if channel.kind == "voice" {
                            NavigationLink(value: Route.voice(serverId: server.id, channelId: channel.id, name: channel.name)) {
                                VStack(alignment: .leading) {
                                    Text("🔊 " + channel.name)
                                    Text(String(localized: "call_channel")).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        } else if channel.kind == "stage" {
                            NavigationLink(value: Route.stage(serverId: server.id, channelId: channel.id, name: channel.name)) {
                                VStack(alignment: .leading) {
                                    Text("🎙 " + channel.name)
                                    Text(String(localized: "stage_channel")).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        } else if channel.kind == "forum" {
                            NavigationLink(value: Route.forum(channelId: channel.id, name: channel.name)) {
                                ChannelLine(name: "💬 " + channel.name, topic: channel.topic, unread: channel.unread)
                            }
                        } else if channel.writes {
                            NavigationLink(value: Route.talk(.channel(serverId: server.id, channelId: channel.id), "# " + channel.name)) {
                                ChannelLine(name: channel.name, topic: channel.topic, unread: channel.unread)
                            }
                        } else {
                            ChannelLine(name: channel.name, topic: channel.topic).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .navigationTitle(title)
        .searchable(text: $words, prompt: String(localized: "search_field"))
        .onSubmit(of: .search) {
            short = words.trimmingCharacters(in: .whitespaces).count < 2
            if short {
                found = nil
            } else {
                let typed = words
                Task { found = await session.search(serverId: server.id, words: typed) }
            }
        }
        .onChange(of: words) {
            if words.isEmpty {
                found = nil
                short = false
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                // The server keeps the choice, so every device of the person follows it.
                Menu {
                    Picker(String(localized: "notices_server"), selection: Binding(
                        get: { notices ?? .every },
                        set: { chosen in
                            Task { if await session.setServerNotices(server.id, chosen) { notices = chosen } }
                        }
                    )) {
                        Text(String(localized: "notices_every")).tag(Notices.every)
                        Text(String(localized: "notices_mentions")).tag(Notices.onlyMentions)
                        Text(String(localized: "notices_silent")).tag(Notices.silent)
                    }
                } label: {
                    Image(systemName: "bell").accessibilityLabel(String(localized: "notices_server"))
                }
                .disabled(notices == nil)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(String(localized: "invite_people")) {
                        Task { inviteLink = await session.makeInvite(server.id) }
                    }
                    Button(String(localized: "events")) { showingEvents = true }
                    Button(String(localized: "bots_listed")) { showingBots = true }
                    if server.mine {
                        Button(String(localized: "server_name")) {
                            newName = title
                            renaming = true
                        }
                    } else {
                        Button(String(localized: "server_leave"), role: .destructive) { leaving = true }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle").accessibilityLabel(String(localized: "settings"))
                }
            }
        }
        // The link goes on only where the person picks it in the system's own sheet.
        .sheet(isPresented: Binding(get: { inviteLink != nil }, set: { if !$0 { inviteLink = nil } })) {
            if let inviteLink {
                VStack(spacing: 16) {
                    Text(inviteLink).textSelection(.enabled).font(.body.monospaced())
                    ShareLink(item: inviteLink) { Label(String(localized: "share_out"), systemImage: "square.and.arrow.up") }
                }
                .padding()
                .presentationDetents([.medium])
            }
        }
        .navigationDestination(isPresented: $showingEvents) { EventsView(serverId: server.id, name: title) }
        .navigationDestination(isPresented: $showingBots) { BotsView(serverId: server.id, name: title) }
        .alert(String(localized: "server_name"), isPresented: $renaming) {
            TextField(String(localized: "server_name"), text: $newName)
            Button(String(localized: "save")) {
                let name = newName
                Task { _ = await session.renameServer(server.id, name) }
            }
            Button(String(localized: "cancel"), role: .cancel) {}
        }
        .confirmationDialog("\(String(localized: "server_leave")): \(title)?", isPresented: $leaving, titleVisibility: .visible) {
            Button(String(localized: "server_leave"), role: .destructive) {
                Task { if await session.leaveServer(server.id) { dismiss() } }
            }
            Button(String(localized: "cancel"), role: .cancel) {}
        }
        .task(id: server.id) {
            await session.loadChannels(server.id)
            notices = await session.serverNotices(server.id)
        }
    }
}

private struct ChannelLine: View {
    let name: String
    let topic: String?
    /// Somebody else wrote in it since it was last read; the name is bold and a dot says so, also to VoiceOver.
    var unread = false

    var body: some View {
        HStack {
            VStack(alignment: .leading) {
                Text("# " + name).fontWeight(unread ? .bold : nil)
                if let topic, !topic.isEmpty { Text(topic).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            if unread {
                Spacer()
                Circle()
                    .fill(Color.accentColor)
                    .frame(width: 8, height: 8)
                    .accessibilityLabel(String(localized: "channel_unread"))
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct SettingsView: View {
    @Binding var look: Look
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var lock: AppLock
    @State private var showingSaved = false
    @State private var showingProfile = false

    var body: some View {
        Form {
            Picker(String(localized: "theme"), selection: $look) {
                ForEach(Look.allCases) { Text($0.label).tag($0) }
            }
            .pickerStyle(.inline)
            NavigationLink(String(localized: "pair_enter"), value: Route.letIn)
            NavigationLink(String(localized: "sessions"), value: Route.devices)
            NavigationLink(String(localized: "security"), value: Route.security)
            NavigationLink(String(localized: "pkg_title"), value: Route.packages)
            Button(String(localized: "profile")) { showingProfile = true }
            Button(String(localized: "saved")) { showingSaved = true }
            if lock.offered {
                Toggle(String(localized: "app_lock_setting"), isOn: Binding(
                    get: { lock.on },
                    set: { wanted in Task { await lock.choose(wanted) } }
                ))
            }
            QuietHoursRows()
            Button(String(localized: "sign_out"), role: .destructive) { Task { await session.signOut() } }
        }
        .navigationTitle(String(localized: "settings"))
        .sheet(isPresented: $showingSaved) { SavedSheet() }
        .sheet(isPresented: $showingProfile) { ProfileSheet() }
    }
}

/// This person's own profile and privacy; each change is the server's to take, and what it kept is shown.
private struct ProfileSheet: View {
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var kept: Profile?
    @State private var name = ""
    @State private var bio = ""
    @State private var pronouns = ""
    @State private var choosing = false
    @State private var chosen: PhotosPickerItem?
    @State private var unreadable = false

    var body: some View {
        NavigationStack {
            Form {
                if let now = kept {
                    Section {
                        // The profile's picture, from the phone's photos; the server checks it as any picture.
                        Button(String(localized: "picture_choose")) { choosing = true }
                            .photosPicker(isPresented: $choosing, selection: $chosen, matching: .images)
                            .onChange(of: chosen) { _, item in
                                guard let item else { return }
                                chosen = nil
                                Task {
                                    guard let data = try? await item.loadTransferable(type: Data.self),
                                          let picture = pictureToSend(data, name: "profile")
                                    else {
                                        unreadable = true
                                        return
                                    }
                                    unreadable = false
                                    if let changed = await session.setProfilePicture(picture) { kept = changed }
                                }
                            }
                        if now.picture != nil {
                            Button(String(localized: "picture_remove"), role: .destructive) {
                                Task { if let changed = await session.setProfilePicture(nil) { kept = changed } }
                            }
                        }
                        if unreadable {
                            Text(String(localized: "picture_bad")).foregroundStyle(palette.bad)
                        }
                    }
                    Section {
                        TextField(String(localized: "profile_name"), text: $name)
                        TextField(String(localized: "profile_bio"), text: $bio, axis: .vertical)
                            .lineLimit(2...5)
                            .onChange(of: bio) { if bio.count > 180 { bio = String(bio.prefix(180)) } }
                        TextField(String(localized: "profile_pronouns"), text: $pronouns)
                            .onChange(of: pronouns) { if pronouns.count > 40 { pronouns = String(pronouns.prefix(40)) } }
                        Button(String(localized: "save")) {
                            Task {
                                if let saved = await session.saveProfile(name: name, bio: bio, pronouns: pronouns) { kept = saved }
                            }
                        }
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty
                            || (name == now.name && bio == now.bio && pronouns == now.pronouns))
                        if let problem = session.problem {
                            Text(problem.text).foregroundStyle(palette.bad)
                        }
                    }
                    Section(String(localized: "dm_from")) {
                        Picker(String(localized: "dm_from"), selection: Binding(
                            get: { now.dmFrom },
                            set: { who in Task { if let changed = await session.setDmFrom(who) { kept = changed } } }
                        )) {
                            Text(String(localized: "dm_everyone")).tag(DmFrom.everyone)
                            Text(String(localized: "dm_friends")).tag(DmFrom.friends)
                            Text(String(localized: "dm_nobody")).tag(DmFrom.nobody)
                        }
                        .pickerStyle(.inline)
                        .labelsHidden()
                    }
                    Toggle(String(localized: "profile_hidden"), isOn: Binding(
                        get: { now.hidden },
                        set: { hidden in Task { if let changed = await session.setHidden(hidden) { kept = changed } } }
                    ))
                } else {
                    Text(String(localized: "loading")).foregroundStyle(.secondary)
                }
            }
            .navigationTitle(String(localized: "profile"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { dismiss() }
                }
            }
            .task {
                if let now = await session.profile() {
                    kept = now
                    name = now.name
                    bio = now.bio
                    pronouns = now.pronouns
                }
            }
        }
    }
}

/// The saved messages, newest first; each can be taken away from the list.
private struct SavedSheet: View {
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [SavedRow]?

    private func remind(_ id: String, _ minutes: UInt32?) {
        Task { if let next = await session.remindSaved(id, minutes) { rows = next } }
    }

    var body: some View {
        NavigationStack {
            List {
                if let rows {
                    if rows.isEmpty { Text(String(localized: "saved_empty")).foregroundStyle(.secondary) }
                    ForEach(rows, id: \.id) { row in
                        VStack(alignment: .leading, spacing: 2) {
                            if !row.from.isEmpty { Text(row.from).font(.headline) }
                            if row.unavailable {
                                Text(String(localized: "saved_unavailable")).foregroundStyle(.secondary)
                            } else {
                                Text(row.preview).lineLimit(4)
                            }
                            if let at = row.remindAt {
                                Text(String(localized: "reminder") + " · " + Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .shortened))
                                    .font(.caption)
                            } else if let was = row.remindedAt {
                                Text(String(format: String(localized: "reminded_at"), Date(timeIntervalSince1970: was / 1000).formatted(date: .abbreviated, time: .shortened)))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .swipeActions {
                            Button(String(localized: "saved_remove"), role: .destructive) {
                                Task { if await session.unsave(row.id) { self.rows = await session.saved() } }
                            }
                        }
                        .contextMenu {
                            if !row.unavailable {
                                Menu(String(localized: "remind")) {
                                    Button(String(localized: "one_hour")) { remind(row.id, 60) }
                                    Button(String(localized: "one_day")) { remind(row.id, 1_440) }
                                    Button(String(localized: "seven_days")) { remind(row.id, 10_080) }
                                }
                            }
                            if row.remindAt != nil {
                                Button(String(localized: "remind_remove")) { remind(row.id, nil) }
                            }
                        }
                    }
                } else {
                    Text(String(localized: "loading")).foregroundStyle(.secondary)
                }
            }
            .navigationTitle(String(localized: "saved"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { dismiss() }
                }
            }
            .task { rows = await session.saved() }
        }
    }
}
