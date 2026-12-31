import SwiftUI

/// Where this account is signed in, which sessions are the person's own devices, and ending the others (the
/// desktop's Sessions page). Ending asks once more on the screen; marking asks for the password again.
struct DevicesView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @State private var ending: Ending?
    @State private var confirming = false
    @State private var marking = false
    @State private var admitting = false
    @State private var sealedCode: String?

    private enum Ending {
        case one(SessionRow), others, unmarked, everywhere
    }

    private func ask(_ what: Ending) {
        ending = what
        confirming = true
    }

    var body: some View {
        let state = session.devices
        List {
            if let done = state.done {
                Text(done.words)
            }
            if state.marking == nil, let problem = state.problem {
                Text(problem.devicesText).foregroundStyle(palette.bad)
            }
            if let view = state.view, view.known {
                Section {
                    Text(String(localized: "sessions_unsure")).foregroundStyle(.secondary)
                    if view.sessions.contains(where: { !$0.current }) {
                        Button(String(localized: "sessions_end_others"), role: .destructive) { ask(.others) }
                            .disabled(state.busy)
                    }
                    // Only where some are marked: otherwise it would end the same ones as the button before it.
                    if view.sessions.contains(where: { $0.trusted }) && view.unmarkedOthers > 0 {
                        Button(String(localized: "sessions_end_unmarked"), role: .destructive) { ask(.unmarked) }
                            .disabled(state.busy)
                    }
                    Button(String(localized: "sign_out_everywhere"), role: .destructive) { ask(.everywhere) }
                        .disabled(state.busy)
                }
                Section {
                    ForEach(view.sessions, id: \.id) { row in
                        SessionLine(row: row, busy: state.busy, end: { ask(.one(row)) })
                    }
                } footer: {
                    Text(String(localized: "device_mark_hint"))
                }
            }
            // The encrypted conversations of this phone: its own code, and letting another device of the person in.
            if let sealedCode {
                Section(String(localized: "sealed_title")) {
                    LabeledContent(String(localized: "sealed_this_device")) {
                        Text(sealedCode).font(.body.monospacedDigit()).textSelection(.enabled)
                    }
                    Button(String(localized: "sealed_admit")) { admitting = true }
                }
            }
        }
        .navigationTitle(String(localized: "sessions"))
        .task {
            await session.loadDevices()
            sealedCode = await session.sealedCode()
        }
        .sheet(isPresented: $admitting) { AdmitSheet() }
        .refreshable { await session.loadDevices() }
        .confirmationDialog(
            ending.map(title) ?? "",
            isPresented: $confirming,
            titleVisibility: .visible,
            presenting: ending
        ) { what in
            Button(String(localized: "session_end"), role: .destructive) {
                Task {
                    switch what {
                    case .one(let row): await session.endDevice(row.id)
                    case .others: await session.endOtherDevices(unmarkedOnly: false)
                    case .unmarked: await session.endOtherDevices(unmarkedOnly: true)
                    case .everywhere: await session.signOutEverywhere()
                    }
                }
            }
            Button(String(localized: "cancel"), role: .cancel) {}
        } message: { what in
            Text(message(what))
        }
        .onChange(of: session.devices.marking) { marking = session.devices.marking != nil }
        .sheet(isPresented: $marking, onDismiss: { session.cancelMark() }) {
            MarkSheet()
        }
    }

    private func message(_ what: Ending) -> String {
        if case .everywhere = what { return String(localized: "sign_out_everywhere_hint") }
        return String(localized: "sessions_unsure")
    }

    private func title(_ what: Ending) -> String {
        switch what {
        case .one(let row): return row.name.isEmpty ? row.label : row.name
        case .others: return String(localized: "sessions_end_others")
        case .unmarked: return String(localized: "sessions_end_unmarked")
        case .everywhere: return String(localized: "sign_out_everywhere")
        }
    }
}

private struct SessionLine: View {
    @EnvironmentObject private var session: Session
    let row: SessionRow
    let busy: Bool
    let end: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(row.name.isEmpty ? row.label : row.name).font(.headline)
            if !row.name.isEmpty { Text(row.label).font(.subheadline) }
            Text(String(format: String(localized: "session_times"), at(row.startedAt), at(row.usedAt)))
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                if row.current { Text(String(localized: "session_this")).font(.caption.bold()) }
                if row.trusted { Text(String(localized: "device_mine")).font(.caption.bold()) }
            }
            HStack {
                if row.trusted {
                    Button(String(localized: "device_unmark")) { Task { await session.unmarkDevice(row.id) } }
                } else {
                    Button(String(localized: "device_mark")) { session.beginMark(row.id) }
                }
                Spacer()
                // This phone's own session ends by signing out (Settings).
                if !row.current {
                    Button(String(localized: "session_end"), role: .destructive, action: end)
                }
            }
            .buttonStyle(.borderless)
            .disabled(busy)
        }
        .accessibilityElement(children: .contain)
    }

    private func at(_ millis: Int64?) -> String {
        guard let millis else { return "—" }
        return Date(timeIntervalSince1970: Double(millis) / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}

/// Marks a session as the person's device: a name if they like, and the password again (or a code of the app).
private struct MarkSheet: View {
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @State private var name = ""
    @State private var password = ""
    @State private var second = ""

    var body: some View {
        let state = session.devices
        NavigationStack {
            Form {
                Text(String(localized: "device_mark_hint")).font(.footnote)
                TextField(String(localized: "device_name"), text: $name)
                    .onChange(of: name) { if name.count > 80 { name = String(name.prefix(80)) } }
                SecureField(String(localized: "password"), text: $password)
                    .textContentType(.password)
                if state.secondFactor {
                    TextField(String(localized: "two_factor_code"), text: $second)
                        .textContentType(.oneTimeCode)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if let problem = state.problem {
                    Text(problem.devicesText).foregroundStyle(palette.bad)
                }
                Button(String(localized: "device_mark")) {
                    let typed = second.trimmingCharacters(in: .whitespaces)
                    Task { await session.markDevice(name: name, password: password, second: typed.isEmpty ? nil : typed) }
                }
                .disabled(state.busy || (password.isEmpty && second.isEmpty))
            }
            .navigationTitle(String(localized: "step_up_title"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "cancel")) { session.cancelMark() }
                }
            }
        }
    }
}

extension Devices.Done {
    var words: String {
        switch self {
        case .ended: return String(localized: "session_ended_unsure")
        case .endedOthers: return String(localized: "sessions_ended_others")
        case .endedUnmarked: return String(localized: "sessions_ended_unmarked")
        case .marked: return String(localized: "device_marked")
        case .unmarked: return String(localized: "device_unmarked")
        }
    }
}

extension Problem {
    /// A problem of the sessions page, where a name that is no short line has words of its own.
    var devicesText: String {
        if case .refused(code: "DEVICE_NAME") = self { return String(localized: "device_name_bad") }
        return text
    }
}
