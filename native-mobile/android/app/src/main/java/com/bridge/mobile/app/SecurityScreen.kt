package com.bridge.mobile.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.Authenticator
import com.bridge.core.PasskeyRow
import com.bridge.core.SecurityView
import com.bridge.mobile.Problem
import com.bridge.mobile.Session
import com.bridge.mobile.Shown
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.launch

/**
 * The account's security, as the desktop's settings have it (rust/bridge-mobile/src/security.rs): the password, sign-in in
 * two steps with an authenticator app and its recovery codes, the e-mail address, and the passkeys made elsewhere.
 * What could lock the person out asks for the password again, and a code of the app when the account has one.
 */
@Composable
fun SecurityScreen(session: Session, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var view by remember { mutableStateOf<SecurityView?>(null) }
    var failed by remember { mutableStateOf(false) }
    var said by remember { mutableStateOf<String?>(null) }
    var codes by remember { mutableStateOf<List<String>?>(null) }
    var app by remember { mutableStateOf<Authenticator?>(null) }
    // Who it is, asked again for what could lock the person out.
    var proof by rememberSaveable { mutableStateOf("") }
    var proofCode by rememberSaveable { mutableStateOf("") }
    var renaming by remember { mutableStateOf<PasskeyRow?>(null) }
    var removing by remember { mutableStateOf<PasskeyRow?>(null) }
    LaunchedEffect(Unit) {
        view = session.security()
        failed = view == null
    }
    val code = { proofCode.trim().ifEmpty { null } }
    val changed = stringResource(R.string.password_changed)
    val sent = stringResource(R.string.email_sent)
    val removed = stringResource(R.string.passkey_removed)
    val kept = stringResource(R.string.passkey_last)

    Scaffold(topBar = { Bar(stringResource(R.string.security), back, session) }) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            said?.let { Text(it, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
            problem?.let { Text(it.securityText(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Assertive }) }
            val now = view
            if (now == null) {
                Text(stringResource(if (failed) R.string.security_load_failed else R.string.loading))
                return@Column
            }

            PasswordPart(onChange = { old, new ->
                scope.launch { if (session.changePassword(old, new)) said = changed }
            })

            Heading(stringResource(R.string.password_needed))
            OutlinedTextField(
                proof, { proof = it },
                label = { Text(stringResource(R.string.password)) },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                modifier = Modifier.fillMaxWidth(),
            )
            if (now.twoFactor) {
                OutlinedTextField(
                    proofCode, { proofCode = it.take(16) },
                    label = { Text(stringResource(R.string.two_factor_code)) },
                    supportingText = { Text(stringResource(R.string.two_factor_hint)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Heading(stringResource(R.string.two_factor))
            Text(
                if (now.twoFactor) stringResource(R.string.two_factor_is_on, now.codesLeft.toString())
                else stringResource(R.string.two_factor_is_off),
            )
            if (!now.twoFactor && app == null) {
                OutlinedButton(onClick = { scope.launch { session.beginTwoFactor(proof)?.let { app = it } } }, enabled = proof.isNotEmpty()) {
                    Text(stringResource(R.string.two_factor_start))
                }
            }
            app?.let { given ->
                AuthenticatorPart(given) { typed ->
                    scope.launch {
                        session.confirmTwoFactor(typed)?.let { shown ->
                            codes = shown
                            app = null
                            view = session.security() ?: view
                        }
                    }
                }
            }
            if (now.twoFactor) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { scope.launch { session.newRecoveryCodes(proof, code())?.let { codes = it; view = session.security() ?: view } } }, enabled = proof.isNotEmpty()) {
                        Text(stringResource(R.string.backup_codes_new))
                    }
                    OutlinedButton(onClick = { scope.launch { session.endTwoFactor(proof, code())?.let { view = it; codes = null } } }, enabled = proof.isNotEmpty()) {
                        Text(stringResource(R.string.two_factor_stop))
                    }
                }
            }
            codes?.let { RecoveryCodes(it) }

            Heading(stringResource(R.string.email_field))
            EmailPart(
                now,
                resend = { scope.launch { if (session.resendEmail()) said = sent } },
                change = { address -> scope.launch { session.setEmail(address, proof, code())?.let { view = it; said = sent } } },
                canChange = proof.isNotEmpty(),
            )

            Heading(stringResource(R.string.passkeys))
            if (now.passkeys.isEmpty()) Text(stringResource(R.string.passkeys_none))
            now.passkeys.forEach { key ->
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(key.name.ifEmpty { key.kindText() }, style = MaterialTheme.typography.titleSmall)
                        Text(
                            stringResource(R.string.passkey_times, day(key.madeAt), key.usedAt?.let(::day) ?: stringResource(R.string.passkey_never)),
                            style = MaterialTheme.typography.bodySmall,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(onClick = { renaming = key }) { Text(stringResource(R.string.passkey_rename)) }
                            TextButton(onClick = { removing = key }, enabled = proof.isNotEmpty()) { Text(stringResource(R.string.passkey_remove)) }
                        }
                    }
                }
            }
        }
    }

    renaming?.let { key ->
        var name by remember(key.id) { mutableStateOf(key.name) }
        AlertDialog(
            onDismissRequest = { renaming = null },
            text = { OutlinedTextField(name, { name = it.take(64) }, singleLine = true) },
            confirmButton = {
                TextButton(onClick = {
                    renaming = null
                    scope.launch { session.renamePasskey(key.id, name)?.let { view = it } }
                }) { Text(stringResource(R.string.save)) }
            },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    removing?.let { key ->
        AlertDialog(
            onDismissRequest = { removing = null },
            text = { Text(key.name.ifEmpty { key.kindText() }) },
            confirmButton = {
                TextButton(onClick = {
                    removing = null
                    scope.launch {
                        when (session.removePasskey(key.id, proof, code())) {
                            true -> { said = removed; view = session.security() ?: view }
                            false -> said = kept
                            null -> Unit
                        }
                    }
                }) { Text(stringResource(R.string.passkey_remove)) }
            },
            dismissButton = { TextButton(onClick = { removing = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@Composable
private fun Heading(text: String) {
    Text(text, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 8.dp).semantics { heading() })
}

@Composable
private fun PasswordPart(onChange: (String, String) -> Unit) {
    var old by rememberSaveable { mutableStateOf("") }
    var new by rememberSaveable { mutableStateOf("") }
    var again by rememberSaveable { mutableStateOf("") }
    Heading(stringResource(R.string.password_change))
    val hidden = PasswordVisualTransformation()
    val password = KeyboardOptions(keyboardType = KeyboardType.Password)
    OutlinedTextField(old, { old = it }, label = { Text(stringResource(R.string.password)) }, singleLine = true, visualTransformation = hidden, keyboardOptions = password, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(new, { new = it }, label = { Text(stringResource(R.string.password_new)) }, singleLine = true, visualTransformation = hidden, keyboardOptions = password, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(
        again, { again = it },
        label = { Text(stringResource(R.string.password_repeat)) },
        singleLine = true,
        visualTransformation = hidden,
        keyboardOptions = password,
        isError = again.isNotEmpty() && again != new,
        supportingText = { if (again.isNotEmpty() && again != new) Text(stringResource(R.string.passwords_differ)) },
        modifier = Modifier.fillMaxWidth(),
    )
    Button(
        onClick = { onChange(old, new); old = ""; new = ""; again = "" },
        enabled = old.isNotEmpty() && new.isNotEmpty() && new == again,
    ) { Text(stringResource(R.string.password_change)) }
}

@Composable
private fun AuthenticatorPart(given: Authenticator, confirm: (String) -> Unit) {
    var typed by rememberSaveable { mutableStateOf("") }
    val picture = remember(given) {
        given.picture?.let { png -> BitmapFactory.decodeByteArray(png, 0, png.size)?.asImageBitmap() }
    }
    picture?.let { Image(it, contentDescription = null, modifier = Modifier.size(200.dp)) }
    Text(stringResource(R.string.two_factor_key, given.secret))
    OutlinedTextField(
        typed, { typed = it.filter(Char::isDigit).take(8) },
        label = { Text(stringResource(R.string.two_factor_code)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
        modifier = Modifier.fillMaxWidth(),
    )
    Button(onClick = { confirm(typed) }, enabled = typed.length >= 6) { Text(stringResource(R.string.two_factor_verify)) }
}

@Composable
private fun RecoveryCodes(codes: List<String>) {
    val context = LocalContext.current
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(stringResource(R.string.backup_codes_once), style = MaterialTheme.typography.bodySmall)
            codes.forEach { Text(it, style = MaterialTheme.typography.titleSmall) }
            TextButton(onClick = {
                val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("", codes.joinToString("\n")))
            }) { Text(stringResource(R.string.copy_text)) }
        }
    }
}

@Composable
private fun EmailPart(now: SecurityView, resend: () -> Unit, change: (String) -> Unit, canChange: Boolean) {
    var address by rememberSaveable { mutableStateOf("") }
    val email = now.email
    Text(
        when {
            email == null -> stringResource(R.string.email_none)
            now.emailConfirmed -> stringResource(R.string.email_confirmed, email)
            else -> stringResource(R.string.email_unconfirmed, email)
        },
    )
    if (email != null && !now.emailConfirmed) OutlinedButton(onClick = resend) { Text(stringResource(R.string.email_resend)) }
    OutlinedTextField(
        address, { address = it.trim().take(254) },
        label = { Text(stringResource(R.string.email_field)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
        modifier = Modifier.fillMaxWidth(),
    )
    OutlinedButton(onClick = { change(address); address = "" }, enabled = canChange && address.contains('@')) {
        Text(stringResource(R.string.email_change))
    }
}

private fun day(ms: Long?): String = ms?.let { DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(it)) } ?: "–"

@Composable
private fun PasskeyRow.kindText(): String = stringResource(
    when (kind) {
        "device" -> R.string.passkey_device
        "phone" -> R.string.passkey_phone
        "security_key" -> R.string.passkey_security_key
        "password_manager" -> R.string.passkey_manager
        else -> R.string.passkey_other
    },
)

/** The server's rules on a new password in the words the screens have; anything else as everywhere. */
@Composable
private fun Shown.securityText(): String = when {
    problem == Problem.Refused && (code == "PASSWORD_SHORT" || code == "PASSWORD_LONG") -> stringResource(R.string.password_new_length)
    problem == Problem.Refused && code == "PASSWORD_COMMON" -> stringResource(R.string.password_common)
    problem == Problem.Refused && code == "PASSWORD_IS_NAME" -> stringResource(R.string.password_is_name)
    problem == Problem.Refused && code == "PASSWORD_LEAKED" -> stringResource(R.string.password_leaked)
    problem == Problem.SecondFactor -> stringResource(R.string.two_factor_hint)
    else -> text()
}
