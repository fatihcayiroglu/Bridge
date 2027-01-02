import SwiftUI

private struct ProblemText: View {
    let problem: Problem?
    @Environment(\.palette) private var palette

    var body: some View {
        if let problem {
            Text(problem.text)
                .foregroundStyle(palette.bad)
                .accessibilityAddTraits(.updatesFrequently)
                .onAppear { UIAccessibility.post(notification: .announcement, argument: problem.text) }
        }
    }
}

struct SignInView: View {
    @EnvironmentObject private var session: Session
    @State private var address: String
    @State private var name = ""
    @State private var password = ""
    @State private var shown = false
    let problem: Problem?
    let busy: Bool

    init(address: String, problem: Problem?, busy: Bool) {
        _address = State(initialValue: address)
        self.problem = problem
        self.busy = busy
    }

    @Environment(\.openURL) private var openURL

    private func open(_ page: AccountPage) {
        if let url = session.accountPageOf(typed: address, page: page) { openURL(url) }
    }

    private func go() {
        guard !busy else { return }
        Task { await session.signIn(typed: address, name: name, password: password) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("Bridge").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                TextField(String(localized: "server_address"), text: $address)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField(String(localized: "username"), text: $name)
                    .textContentType(.username)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                HStack {
                    Group {
                        if shown {
                            TextField(String(localized: "password"), text: $password)
                        } else {
                            SecureField(String(localized: "password"), text: $password)
                        }
                    }
                    .textContentType(.password)
                    .submitLabel(.go)
                    .onSubmit(go)
                    Button(String(localized: shown ? "hide_password" : "show_password")) { shown.toggle() }
                        .font(.footnote)
                }
                ProblemText(problem: problem)
                Button(action: go) {
                    Text(String(localized: busy ? "loading" : "sign_in")).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(busy)
                Button(String(localized: "pair_open")) { session.pairWithAnother(typed: address) }
                    .frame(maxWidth: .infinity)
                    .disabled(busy)
                // Made and set anew on the server's page, in the browser: it may ask for proof that somebody is no machine.
                HStack {
                    Button(String(localized: "create_account")) { open(.register) }
                    Spacer()
                    Button(String(localized: "forgot_password")) { open(.forgot) }
                }
                .font(.footnote)
                .disabled(busy)
            }
            .textFieldStyle(.roundedBorder)
            .disabled(busy)
            .frame(maxWidth: 420)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
    }
}

struct CodeView: View {
    @EnvironmentObject private var session: Session
    @State private var code = ""
    let problem: Problem?
    let busy: Bool

    private func go() {
        guard !busy, !code.isEmpty else { return }
        Task { await session.secondStep(code) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Bridge").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            // An app's code or a recovery code: both are typed as they are.
            TextField(String(localized: "two_factor_code"), text: $code)
                .textContentType(.oneTimeCode)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(go)
                .onChange(of: code) { _, new in if new.count > 32 { code = String(new.prefix(32)) } }
            ProblemText(problem: problem)
            Button(action: go) { Text(String(localized: "verify")).frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
                .disabled(busy || code.isEmpty)
            Button(String(localized: "back")) { session.backToSignIn() }.disabled(busy)
        }
        .textFieldStyle(.roundedBorder)
        .frame(maxWidth: 420)
        .padding(24)
    }
}
