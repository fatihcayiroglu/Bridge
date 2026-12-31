import SwiftUI
import UIKit

/// The account's security, as the desktop's settings have it (rust/bridge-mobile/src/security.rs): the password, sign-in
/// in two steps with an authenticator app and its recovery codes, the e-mail address, and the passkeys made elsewhere.
/// What could lock the person out asks for the password again, and a code of the app when the account has one.
struct AccountSecurityView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.palette) private var palette
    @State private var view: SecurityView?
    @State private var failed = false
    @State private var said: String?
    @State private var codes: [String]?
    @State private var app: Authenticator?
    @State private var typedCode = ""
    @State private var old = ""
    @State private var new = ""
    @State private var again = ""
    @State private var proof = ""
    @State private var proofCode = ""
    @State private var address = ""
    @State private var renaming: PasskeyRow?
    @State private var name = ""
    @State private var removing: PasskeyRow?

    private var code: String? {
        let trimmed = proofCode.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? nil : trimmed
    }

    var body: some View {
        Form {
            if let said { Section { Text(said) } }
            if let problem = session.problem { Section { Text(problem.securityText).foregroundStyle(palette.bad) } }
            if let now = view {
                Section(String(localized: "password_change")) {
                    SecureField(String(localized: "password"), text: $old).textContentType(.password)
                    SecureField(String(localized: "password_new"), text: $new).textContentType(.newPassword)
                    SecureField(String(localized: "password_repeat"), text: $again).textContentType(.newPassword)
                    if !again.isEmpty, again != new {
                        Text(String(localized: "passwords_differ")).foregroundStyle(palette.bad)
                    }
                    Button(String(localized: "password_change")) {
                        let (was, will) = (old, new)
                        old = ""; new = ""; again = ""
                        Task { if await session.changePassword(old: was, new: will) { said = String(localized: "password_changed") } }
                    }
                    .disabled(old.isEmpty || new.isEmpty || new != again)
                }

                Section(String(localized: "password_needed")) {
                    SecureField(String(localized: "password"), text: $proof).textContentType(.password)
                    if now.twoFactor {
                        TextField(String(localized: "two_factor_code"), text: $proofCode)
                            .textContentType(.oneTimeCode)
                            .textInputAutocapitalization(.never)
                        Text(String(localized: "two_factor_hint")).font(.footnote).foregroundStyle(.secondary)
                    }
                }

                Section(String(localized: "two_factor")) {
                    Text(now.twoFactor
                        ? String(format: String(localized: "two_factor_is_on"), String(now.codesLeft))
                        : String(localized: "two_factor_is_off"))
                    if !now.twoFactor, app == nil {
                        Button(String(localized: "two_factor_start")) {
                            Task { if let given = await session.beginTwoFactor(password: proof) { app = given } }
                        }
                        .disabled(proof.isEmpty)
                    }
                    if let given = app {
                        if let png = given.picture, let image = UIImage(data: png) {
                            Image(uiImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 200, height: 200)
                                .accessibilityHidden(true)
                        }
                        Text(String(format: String(localized: "two_factor_key"), given.secret)).textSelection(.enabled)
                        TextField(String(localized: "two_factor_code"), text: $typedCode)
                            .keyboardType(.numberPad)
                            .textContentType(.oneTimeCode)
                        Button(String(localized: "two_factor_verify")) {
                            Task {
                                if let shown = await session.confirmTwoFactor(code: typedCode) {
                                    codes = shown
                                    app = nil
                                    typedCode = ""
                                    view = await session.security() ?? view
                                }
                            }
                        }
                        .disabled(typedCode.count < 6)
                    }
                    if now.twoFactor {
                        Button(String(localized: "backup_codes_new")) {
                            Task {
                                if let shown = await session.newRecoveryCodes(password: proof, code: code) {
                                    codes = shown
                                    view = await session.security() ?? view
                                }
                            }
                        }
                        .disabled(proof.isEmpty)
                        Button(String(localized: "two_factor_stop"), role: .destructive) {
                            Task { if let changed = await session.endTwoFactor(password: proof, code: code) { view = changed; codes = nil } }
                        }
                        .disabled(proof.isEmpty)
                    }
                    if let codes {
                        Text(String(localized: "backup_codes_once")).font(.footnote)
                        ForEach(codes, id: \.self) { Text($0).font(.body.monospaced()) }
                        Button(String(localized: "copy_text")) { UIPasteboard.general.string = codes.joined(separator: "\n") }
                    }
                }

                Section(String(localized: "email_field")) {
                    if let email = now.email {
                        Text(String(format: String(localized: now.emailConfirmed ? "email_confirmed" : "email_unconfirmed"), email))
                        if !now.emailConfirmed {
                            Button(String(localized: "email_resend")) {
                                Task { if await session.resendEmail() { said = String(localized: "email_sent") } }
                            }
                        }
                    } else {
                        Text(String(localized: "email_none"))
                    }
                    TextField(String(localized: "email_field"), text: $address)
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button(String(localized: "email_change")) {
                        let typed = address
                        Task {
                            if let changed = await session.setEmail(typed, password: proof, code: code) {
                                view = changed
                                address = ""
                                said = String(localized: "email_sent")
                            }
                        }
                    }
                    .disabled(proof.isEmpty || !address.contains("@"))
                }

                Section(String(localized: "passkeys")) {
                    if now.passkeys.isEmpty { Text(String(localized: "passkeys_none")) }
                    ForEach(now.passkeys, id: \.id) { key in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(key.name.isEmpty ? key.kindText : key.name).font(.headline)
                            Text(String(format: String(localized: "passkey_times"), day(key.madeAt), key.usedAt.map(day) ?? String(localized: "passkey_never")))
                                .font(.footnote).foregroundStyle(.secondary)
                            HStack {
                                Button(String(localized: "passkey_rename")) { name = key.name; renaming = key }
                                Spacer()
                                Button(String(localized: "passkey_remove"), role: .destructive) { removing = key }
                                    .disabled(proof.isEmpty)
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
            } else {
                Text(String(localized: failed ? "security_load_failed" : "loading"))
            }
        }
        .navigationTitle(String(localized: "security"))
        .task {
            view = await session.security()
            failed = view == nil
        }
        .alert(String(localized: "passkey_rename"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField(String(localized: "passkey_rename"), text: $name)
            Button(String(localized: "save")) {
                guard let key = renaming else { return }
                let typed = String(name.prefix(64))
                Task { if let changed = await session.renamePasskey(key.id, name: typed) { view = changed } }
            }
            Button(String(localized: "cancel"), role: .cancel) {}
        }
        .confirmationDialog(
            removing.map { $0.name.isEmpty ? $0.kindText : $0.name } ?? "",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            titleVisibility: .visible
        ) {
            Button(String(localized: "passkey_remove"), role: .destructive) {
                guard let key = removing else { return }
                Task {
                    switch await session.removePasskey(key.id, password: proof, code: code) {
                    case true?:
                        said = String(localized: "passkey_removed")
                        view = await session.security() ?? view
                    case false?: said = String(localized: "passkey_last")
                    case nil: break
                    }
                }
            }
        }
    }

    private func day(_ ms: Int64?) -> String {
        guard let ms else { return "–" }
        return Date(timeIntervalSince1970: Double(ms) / 1000).formatted(date: .abbreviated, time: .omitted)
    }
}

extension PasskeyRow {
    var kindText: String {
        switch kind {
        case "device": String(localized: "passkey_device")
        case "phone": String(localized: "passkey_phone")
        case "security_key": String(localized: "passkey_security_key")
        case "password_manager": String(localized: "passkey_manager")
        default: String(localized: "passkey_other")
        }
    }
}

extension Problem {
    /// The server's rules on a new password in the words the screens have; anything else as everywhere.
    var securityText: String {
        switch self {
        case .refused(code: "PASSWORD_SHORT"), .refused(code: "PASSWORD_LONG"): String(localized: "password_new_length")
        case .refused(code: "PASSWORD_COMMON"): String(localized: "password_common")
        case .refused(code: "PASSWORD_IS_NAME"): String(localized: "password_is_name")
        case .refused(code: "PASSWORD_LEAKED"): String(localized: "password_leaked")
        case .secondFactor: String(localized: "two_factor_hint")
        default: text
        }
    }
}
