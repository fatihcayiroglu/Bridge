import SwiftUI

/// The code as squares: dark on white whatever the theme, with the quiet border a reader needs. VoiceOver reads the
/// letters beside it instead.
private struct Squares: View {
    let rows: [String]

    var body: some View {
        Canvas { context, size in
            let n = CGFloat(rows.count)
            let cell = size.width / n
            for (y, row) in rows.enumerated() {
                for (x, c) in row.enumerated() where c == "1" {
                    let r = CGRect(x: CGFloat(x) * cell, y: CGFloat(y) * cell, width: cell + 0.5, height: cell + 0.5)
                    context.fill(Path(r), with: .color(.black))
                }
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .padding(16)
        .background(Color.white)
        .frame(maxWidth: 280)
        .accessibilityHidden(true)
    }
}

/// A new device: its code, until another device lets it in.
struct PairView: View {
    let address: String
    let offer: PairOffer?
    let read: Bool
    let ended: Paired?
    let problem: Problem?
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                Text(String(localized: "pair_open")).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                if let problem {
                    Text(problem.pairText).foregroundStyle(palette.bad)
                } else if let ended {
                    Text(String(localized: ended == .refused ? "pair_refused" : "pair_over"))
                } else if let offer {
                    Text(String(localized: "pair_help")).font(.callout)
                    Squares(rows: offer.rows)
                    Text(offer.code).font(.system(.title, design: .monospaced))
                    Text(String(localized: read ? "pair_seen" : "pair_waiting"))
                } else {
                    Text(String(localized: "pair_getting"))
                }
                if ended != nil || problem != nil {
                    Button(String(localized: "pair_again")) { session.pairWithAnother(typed: address) }
                        .buttonStyle(.borderedProminent)
                }
                Button(String(localized: "back")) { session.stopPairing() }
            }
            .padding(24)
            .frame(maxWidth: .infinity)
        }
    }
}

/// A signed-in device lets a new one in, after the password again.
struct LetInView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var password = ""
    @State private var second = ""

    var body: some View {
        let state = session.letIn
        Form {
            if let ask = state.ask, let done = state.done {
                Text(done == .allowed
                    ? String(format: String(localized: "pair_allowed"), ask.client)
                    : String(localized: "pair_refused_here"))
                Button(String(localized: "back")) {
                    session.letInAgain()
                    dismiss()
                }
            } else if let ask = state.ask {
                Section {
                    Text(String(format: String(localized: "pair_ask"), ask.client))
                    Text(String(format: String(localized: "pair_ask_only"), ask.code))
                    if ask.otherNetwork {
                        Text(String(localized: "pair_other_network")).foregroundStyle(palette.bad)
                    }
                } header: {
                    Text(String(localized: "pair_ask_title"))
                }
                SecureField(String(localized: "password"), text: $password)
                    .textContentType(.password)
                if state.secondFactor {
                    TextField(String(localized: "two_factor_code"), text: $second)
                        .textContentType(.oneTimeCode)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if let problem = state.problem {
                    Text(problem.pairText).foregroundStyle(palette.bad)
                }
                // Refusing is as easy to reach as allowing, and comes first.
                Button(String(localized: "pair_refuse"), role: .destructive) { Task { await session.pairRefuse() } }
                    .disabled(state.busy)
                Button(String(localized: "pair_allow")) {
                    let typed = second.trimmingCharacters(in: .whitespaces)
                    Task { await session.pairAllow(password: password, second: typed.isEmpty ? nil : typed) }
                }
                .disabled(state.busy || (password.isEmpty && second.isEmpty))
            } else {
                Text(String(localized: "pair_enter_help"))
                TextField(String(localized: "pair_code"), text: $code)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .onSubmit { Task { await session.pairLook(code) } }
                if let problem = state.problem {
                    Text(problem.pairText).foregroundStyle(palette.bad)
                }
                Button(String(localized: "verify")) { Task { await session.pairLook(code) } }
                    .disabled(state.busy || code.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .navigationTitle(String(localized: "pair_enter"))
        .onDisappear { session.letInAgain() }
    }
}
