import SwiftUI

extension SealedTrouble {
    /// The words of a step of encrypted conversations that went wrong.
    var text: String {
        switch self {
        case .store: return String(localized: "sealed_store_failed")
        case .notReached: return String(localized: "server_unreachable")
        case .nobodyReady: return String(localized: "sealed_nobody_ready")
        case .codeChanged: return String(localized: "sealed_code_changed")
        case .noSuchDevice: return String(localized: "sealed_no_such_device")
        case .nothingToShare: return String(localized: "sealed_nothing_to_share")
        case .notDone: return String(localized: "sealed_not_open")
        }
    }
}

/// What an encrypted conversation shows below its lines on this phone (ADR-0016): the composer when this phone takes
/// part, otherwise why not and the one step that helps. Nothing is ever sent readable instead.
struct SealedFoot<Composer: View>: View {
    let place: Place
    let standing: SealedStanding?
    @ViewBuilder let composer: () -> Composer
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @State private var trouble: SealedTrouble?
    @State private var code: String?
    @State private var trust: SealedTrust?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let trouble {
                Text(trouble.text).foregroundStyle(palette.bad).font(.footnote)
            }
            switch standing {
            case nil:
                Text(String(localized: "keys_elsewhere")).foregroundStyle(.secondary)
            case .outside:
                Text(String(localized: "sealed_outside")).foregroundStyle(.secondary)
                if let code {
                    Text(String(localized: "sealed_this_device")).font(.caption)
                    Text(code).font(.headline.monospacedDigit()).textSelection(.enabled)
                }
            case .stopped, .behind:
                Text(String(localized: standing == .stopped ? "sealed_stopped" : "sealed_behind"))
                Button(String(localized: "sealed_restart")) {
                    Task { trouble = await session.sealedRestart(place) }
                }
                .buttonStyle(.bordered)
            case .replaced:
                Text(String(localized: "sealed_replaced"))
                Button(String(localized: "sealed_rejoin")) {
                    Task { await session.sealedRejoin(place) }
                }
                .buttonStyle(.bordered)
            case .active, .plain:
                if trust == .changed {
                    Text(String(localized: "sealed_keys_changed")).foregroundStyle(palette.bad)
                } else if standing == .active {
                    Label(String(localized: "sealed_on"), systemImage: "lock.fill")
                        .font(.caption).foregroundStyle(.secondary).padding(.horizontal, 16)
                }
                composer()
            }
        }
        .padding(.horizontal, standing == .active || standing == .plain ? 0 : 16)
        .padding(.vertical, standing == .active || standing == .plain ? 0 : 8)
        .task(id: standing) {
            if standing == .outside { code = await session.sealedCode() }
            if case .direct = place, standing == .active { trust = await session.sealedTrust(place) }
        }
    }
}

/// Turning encryption on in a conversation: what it means first, and only for good after a second press.
struct BeginSealedSheet: View {
    let place: Place
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var trouble: SealedTrouble?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Text(String(localized: "sealed_about"))
                Text(String(localized: "sealed_meta")).font(.footnote).foregroundStyle(.secondary)
                if let trouble {
                    Text(trouble.text).foregroundStyle(palette.bad)
                }
                Button(String(localized: "sealed_confirm")) {
                    busy = true
                    Task {
                        let failed = await session.sealedBegin(place)
                        busy = false
                        if let failed { trouble = failed } else { dismiss() }
                    }
                }
                .disabled(busy)
            }
            .navigationTitle(String(localized: "sealed_title"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "cancel")) { dismiss() }
                }
            }
        }
    }
}

/// The safety code of a conversation of two, to compare in person or by phone.
struct SafetyCodeSheet: View {
    let place: Place
    let name: String
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var code: String?
    @State private var trust: SealedTrust?
    @State private var trouble: SealedTrouble?

    var body: some View {
        NavigationStack {
            Form {
                Text(String(localized: "sealed_compare"))
                if let code {
                    Text(code).font(.title3.monospacedDigit()).textSelection(.enabled)
                }
                Text(String(localized: trust == .verified ? "sealed_verified" : "sealed_unverified")).font(.caption)
                if trust == .changed {
                    Text(String(localized: "sealed_keys_changed")).foregroundStyle(palette.bad)
                }
                if let trouble {
                    Text(trouble.text).foregroundStyle(palette.bad)
                }
                if let code, trust != .verified {
                    Button(String(localized: "sealed_same")) { decide(code, verified: true) }
                    if trust == .changed {
                        Button(String(localized: "sealed_go_on")) { decide(code, verified: false) }
                    }
                }
            }
            .navigationTitle(String(format: String(localized: "sealed_code_with"), name))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "back")) { dismiss() }
                }
            }
            .task {
                code = await session.safetyCode(place)
                trust = await session.sealedTrust(place)
            }
        }
    }

    private func decide(_ code: String, verified: Bool) {
        Task {
            trouble = await session.sealedDecide(place, code: code, verified: verified)
            trust = await session.sealedTrust(place)
        }
    }
}

/// Lets another device of the person into the encrypted conversations here, by the code it shows.
struct AdmitSheet: View {
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var trouble: SealedTrouble?
    @State private var admitted = false

    var body: some View {
        NavigationStack {
            Form {
                if admitted {
                    Text(String(localized: "sealed_admitted"))
                } else {
                    TextField(String(localized: "sealed_admit_about"), text: $code)
                        .keyboardType(.numberPad)
                    Button(String(localized: "sealed_admit")) {
                        Task {
                            let failed = await session.sealedAdmit(code)
                            if let failed { trouble = failed } else { admitted = true }
                        }
                    }
                    .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                if let trouble {
                    Text(trouble.text).foregroundStyle(palette.bad)
                }
            }
            .navigationTitle(String(localized: "sealed_admit"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: admitted ? "back" : "cancel")) { dismiss() }
                }
            }
        }
    }
}
