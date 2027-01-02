import SwiftUI

private let kinds: [(String, String)] = [("theme", "pkg_kind_theme"), ("game", "pkg_kind_game"), ("template", "pkg_kind_template")]

/// The packages of the marketplace (A13): themes, games and community templates. A package is looked into on the phone
/// before anybody is asked: its file is checked against the publisher's key and what it asks to be allowed is shown.
/// Installing agrees to exactly that, after a question that names it; a publisher's new key is agreed to by itself. A
/// template makes a community. Themes and games are used in Bridge on the web and the computer.
struct PackagesView: View {
    @EnvironmentObject private var session: Session
    @State private var kind = "theme"
    @State private var category = ""
    @State private var categories: [String] = []
    @State private var words = ""
    @State private var rows: [PackageRow]?
    @State private var total: UInt64 = 0
    @State private var more = false
    @State private var open: PackageView?

    var body: some View {
        List {
            if let problem = session.problem {
                Text(problem.text).foregroundStyle(.red)
            }
            Picker(String(localized: "pkg_title"), selection: $kind) {
                ForEach(kinds, id: \.0) { Text(String(localized: String.LocalizationValue($0.1))).tag($0.0) }
            }
            .pickerStyle(.segmented)
            if !categories.isEmpty {
                Picker(String(localized: "pkg_all_categories"), selection: $category) {
                    Text(String(localized: "pkg_all_categories")).tag("")
                    ForEach(categories, id: \.self) { Text(categoryWords($0)).tag($0) }
                }
            }
            if rows == nil {
                Text(String(localized: "loading"))
            } else if let shown = rows, shown.isEmpty {
                Text(String(localized: "pkg_none")).foregroundStyle(.secondary)
            }
            ForEach(rows ?? [], id: \.id) { row in
                Button {
                    Task { if let one = await session.packageOf(row.id) { open = one } }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(row.name).font(.headline)
                        Text(String(format: String(localized: "pkg_by"), row.by)).font(.caption).foregroundStyle(.secondary)
                        if !row.summary.isEmpty { Text(row.summary) }
                        if row.mine { Text(String(localized: "pkg_installed")).font(.caption2).foregroundStyle(.tint) }
                        if let why = row.stopped.first { Text(halt(why, nil)).font(.caption2).foregroundStyle(.red) }
                    }
                }
                .buttonStyle(.plain)
            }
            if more, let shown = rows {
                Button(String(format: String(localized: "pkg_more"), String(shown.count), String(total))) {
                    Task {
                        if let next = await session.packages(kind, words, in: category, from: UInt64(shown.count)) {
                            rows = shown + next.rows
                            total = next.total
                            more = next.more
                        }
                    }
                }
            }
        }
        .navigationTitle(String(localized: "pkg_title"))
        .searchable(text: $words, prompt: String(localized: "pkg_search"))
        .task(id: kind) {
            category = ""
            categories = await session.packageCategories(kind) ?? []
        }
        .task(id: "\(kind)|\(category)|\(words)") {
            // Typing on cancels this one: the shelf is asked once the words rest.
            if !words.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            if Task.isCancelled { return }
            await read()
        }
        .navigationDestination(item: $open) { shown in
            PackageDetailView(shown: shown, changed: { open = $0 })
                .onDisappear { Task { await read() } }
        }
    }

    private func read() async {
        guard let shelf = await session.packages(kind, words, in: category) else { return }
        rows = shelf.rows
        total = shelf.total
        more = shelf.more
    }
}

private struct PackageDetailView: View {
    let shown: PackageView
    let changed: (PackageView) -> Void
    @EnvironmentObject private var session: Session
    @State private var asking = false
    @State private var naming = false
    @State private var name = ""
    @State private var made = false

    private var rekeyed: Bool { session.problem == .refused(code: "PUBLISHER_KEY_CHANGED") }

    var body: some View {
        List {
            if let problem = session.problem, !rekeyed {
                if case .refused(let code) = problem, let words = refusal(code) {
                    Text(words).foregroundStyle(.red)
                } else {
                    Text(problem.text).foregroundStyle(.red)
                }
            }
            if made { Text(String(localized: "pkg_created")) }
            Section {
                Text(String(format: String(localized: "pkg_by"), shown.by))
                if shown.verified, let domain = shown.domain {
                    Text(String(format: String(localized: "pkg_verified"), domain)).font(.caption).foregroundStyle(.secondary)
                } else {
                    Text(String(localized: "pkg_not_verified")).font(.caption).foregroundStyle(.secondary)
                }
                if !shown.summary.isEmpty { Text(shown.summary) }
                Text(whole).foregroundStyle(shown.whole == .whole ? Color.primary : Color.red)
            }
            Section(String(localized: "pkg_wants")) {
                if shown.asks.isEmpty { Text(String(localized: "pkg_wants_nothing")) }
                ForEach(shown.asks, id: \.self) { Text(permission($0)) }
            }
            Section {
                if let why = shown.halted { Text(halt(why, shown.reason)).foregroundStyle(.red) }
                if let about = shown.description, !about.trimmingCharacters(in: .whitespaces).isEmpty { Text(about) }
                if shown.kind != "template" {
                    Text(String(localized: "pkg_elsewhere")).font(.footnote).foregroundStyle(.secondary)
                }
                if shown.kind == "template" {
                    Button(String(localized: "pkg_use_template")) { naming = true }.disabled(shown.halted != nil)
                } else if let mine = shown.mine {
                    Text(String(localized: "pkg_installed")).foregroundStyle(.tint)
                    if let blocked = mine.blocked {
                        Text(String(format: String(localized: "pkg_blocked"), blocked)).foregroundStyle(.red)
                    }
                    Button(String(localized: "pkg_remove"), role: .destructive) {
                        Task { if let next = await session.removePackage(shown) { changed(next) } }
                    }
                } else {
                    Button(String(localized: "pkg_install")) { asking = true }.disabled(shown.halted != nil)
                }
            }
        }
        .navigationTitle(shown.name)
        .alert(shown.name, isPresented: $asking) {
            Button(String(localized: "pkg_install")) { install(newKey: false) }
            Button(String(localized: "close"), role: .cancel) {}
        } message: {
            Text(shown.asks.isEmpty
                ? String(localized: "pkg_wants_nothing")
                : String(localized: "pkg_wants") + ": " + shown.asks.map(permission).joined(separator: ", "))
        }
        // Somebody else may have taken the publisher's place: the new key is agreed to by itself, never on the way.
        .alert(String(localized: "pkg_key_changed"), isPresented: Binding(get: { rekeyed }, set: { if !$0 { session.problem = nil } })) {
            Button(String(localized: "pkg_accept_key")) {
                session.problem = nil
                install(newKey: true)
            }
            Button(String(localized: "close"), role: .cancel) { session.problem = nil }
        } message: {
            Text(String(localized: "pkg_key_changed_about"))
        }
        .alert(String(localized: "pkg_use_template"), isPresented: $naming) {
            TextField(String(localized: "pkg_community_name"), text: $name)
            Button(String(localized: "pkg_use_template")) {
                Task { made = await session.useTemplate(shown, name) }
            }
            .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
            Button(String(localized: "close"), role: .cancel) {}
        }
    }

    private var whole: String {
        switch shown.whole {
        case .whole: return String(localized: "pkg_whole")
        case .changed: return String(localized: "pkg_changed")
        case .unknown: return String(localized: "pkg_unchecked")
        }
    }

    private func install(newKey: Bool) {
        Task { if let next = await session.installPackage(shown, newKey: newKey) { changed(next) } }
    }
}

/// What a package asks to be allowed, in words; one the phone does not know is named as the server names it.
private func permission(_ name: String) -> String {
    switch name {
    case "messages:read": return String(localized: "pkg_perm_messages_read")
    case "messages:send": return String(localized: "pkg_perm_messages_send")
    case "messages:delete": return String(localized: "pkg_perm_messages_delete")
    case "members:read": return String(localized: "pkg_perm_members_read")
    case "roles:assign": return String(localized: "pkg_perm_roles_assign")
    case "presence:write": return String(localized: "pkg_perm_presence_write")
    case "voice:party": return String(localized: "pkg_perm_voice_party")
    default: return String(format: String(localized: "pkg_perm_unknown"), name)
    }
}

/// Why a package must not be installed here, from the phone's own check or the server's reasons.
private func halt(_ why: String, _ reason: String?) -> String {
    switch why {
    case "PACKAGE_STOPPED": return String(format: String(localized: "pkg_blocked"), reason ?? "")
    case "NOT_WHAT_WAS_SIGNED": return String(localized: "pkg_changed")
    case "NOT_CHECKED": return String(localized: "pkg_unchecked")
    case "NEEDS_COMMUNITY": return String(localized: "pkg_needs_community")
    case "games_off": return String(localized: "pkg_games_off")
    case "needs_newer_bridge": return String(localized: "pkg_newer_bridge")
    case "needs_older_bridge", "unknown_server_version": return String(localized: "pkg_older_bridge")
    case "other_client": return String(localized: "pkg_only_browser")
    default: return why
    }
}

/// What the server or the phone refused about a package, in words; nil for any other refusal.
private func refusal(_ code: String) -> String? {
    switch code {
    case "NOT_AVAILABLE", "NOT_INSTALLABLE", "INCOMPATIBLE": return String(localized: "pkg_not_available")
    case "NOT_WHAT_WAS_SIGNED": return String(localized: "pkg_changed")
    case "TOO_MANY": return String(localized: "pkg_too_many")
    case "OLDER_VERSION": return String(localized: "pkg_older_version")
    default: return nil
    }
}

/// A category in words; one the phone does not know is named as the server names it.
private func categoryWords(_ name: String) -> String {
    switch name {
    case "dark": return String(localized: "pkg_cat_dark")
    case "light": return String(localized: "pkg_cat_light")
    case "contrast": return String(localized: "pkg_cat_contrast")
    case "colorful": return String(localized: "pkg_cat_colorful")
    case "minimal": return String(localized: "pkg_cat_minimal")
    case "other": return String(localized: "pkg_cat_other")
    case "moderation": return String(localized: "pkg_cat_moderation")
    case "welcome": return String(localized: "pkg_cat_welcome")
    case "fun": return String(localized: "pkg_cat_fun")
    case "tools": return String(localized: "pkg_cat_tools")
    case "integration": return String(localized: "pkg_cat_integration")
    case "action": return String(localized: "pkg_cat_action")
    case "adventure": return String(localized: "pkg_cat_adventure")
    case "board": return String(localized: "pkg_cat_board")
    case "cards": return String(localized: "pkg_cat_cards")
    case "puzzle": return String(localized: "pkg_cat_puzzle")
    case "racing": return String(localized: "pkg_cat_racing")
    case "role": return String(localized: "pkg_cat_role")
    case "simulation": return String(localized: "pkg_cat_simulation")
    case "sports": return String(localized: "pkg_cat_sports")
    case "strategy": return String(localized: "pkg_cat_strategy")
    case "community": return String(localized: "pkg_cat_community")
    case "gaming": return String(localized: "pkg_cat_gaming")
    case "education": return String(localized: "pkg_cat_education")
    case "work": return String(localized: "pkg_cat_work")
    case "creative": return String(localized: "pkg_cat_creative")
    case "technology": return String(localized: "pkg_cat_technology")
    default: return name
    }
}
