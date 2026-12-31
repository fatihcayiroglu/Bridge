import SwiftUI

/// The catalog's bots for a community (A13): what each asks to be allowed is shown, and adding one agrees to exactly
/// that, after a question that names it. Making bots and the packages of the marketplace stay on the web and the
/// desktop.
struct BotsView: View {
    let serverId: String
    let name: String
    @EnvironmentObject private var session: Session
    @State private var bots: [BotRow]?
    @State private var loaded = false
    @State private var words = ""
    @State private var asking: BotRow?

    var body: some View {
        List {
            if let problem = session.problem {
                Text(problem.text).foregroundStyle(.red)
            }
            if !loaded {
                Text(String(localized: "loading"))
            } else if let shown = bots, shown.isEmpty {
                Text(String(localized: "bots_none")).foregroundStyle(.secondary)
            }
            ForEach(bots ?? [], id: \.id) { bot in
                VStack(alignment: .leading, spacing: 4) {
                    Text(bot.name).font(.headline)
                    Text(bot.author).font(.caption).foregroundStyle(.secondary)
                    if !bot.about.isEmpty { Text(bot.about) }
                    Text(asked(bot)).font(.caption2).foregroundStyle(.secondary)
                    if bot.here {
                        Button(String(localized: "bot_remove")) {
                            Task { if let next = await session.removeBot(serverId, bot.id) { bots = next } }
                        }
                        .buttonStyle(.bordered)
                    } else if bot.mayAdd {
                        Button(String(localized: "bot_add")) { asking = bot }
                            .buttonStyle(.bordered)
                    }
                }
            }
        }
        .navigationTitle(String(localized: "bots_listed") + " · " + name)
        .searchable(text: $words, prompt: String(localized: "search_field"))
        .task(id: words) {
            // Typing on cancels this one: the catalog is asked once the words rest.
            if !words.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            if Task.isCancelled { return }
            bots = await session.bots(serverId, words)
            loaded = true
        }
        .alert(
            String(localized: "bot_add"),
            isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }),
            presenting: asking
        ) { bot in
            Button(String(localized: "bot_add")) {
                Task { if let next = await session.addBot(serverId, bot) { bots = next } }
            }
            Button(String(localized: "close"), role: .cancel) {}
        } message: { bot in
            Text(String(format: String(localized: "bot_add_ask"), bot.name, asked(bot)))
        }
    }

    /// What a bot asks to be allowed, in words; one the phone does not know is named as the server names it.
    private func asked(_ bot: BotRow) -> String {
        bot.asks.map { ask in
            switch ask {
            case "commands": return String(localized: "bot_scope_commands")
            case "messages:reply": return String(localized: "bot_scope_reply")
            default: return ask
            }
        }.joined(separator: ", ")
    }
}
