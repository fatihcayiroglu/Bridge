package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.bridge.core.AccountPage
import com.bridge.mobile.Screen
import com.bridge.mobile.Session
import com.bridge.mobile.Shown
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

@Composable
private fun Form(content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxSize()
            .safeDrawingPadding()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(Modifier.widthIn(max = 420.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
            content()
        }
    }
}

/** Read out as soon as it appears. */
@Composable
private fun ProblemText(problem: Shown?) {
    if (problem == null) return
    Text(
        problem.text(),
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

@Composable
fun SignInScreen(scope: CoroutineScope, session: Session, screen: Screen.SignIn) {
    var address by rememberSaveable(screen.address) { mutableStateOf(screen.address) }
    var name by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var shown by rememberSaveable { mutableStateOf(false) }
    val go = { if (!screen.busy) scope.launch { session.signIn(address, name, password) } }
    Form {
        OutlinedTextField(
            value = address,
            onValueChange = { address = it },
            label = { Text(stringResource(R.string.server_address)) },
            singleLine = true,
            enabled = !screen.busy,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text(stringResource(R.string.username)) },
            singleLine = true,
            enabled = !screen.busy,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text(stringResource(R.string.password)) },
            singleLine = true,
            enabled = !screen.busy,
            visualTransformation = if (shown) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { go() }),
            trailingIcon = {
                TextButton(onClick = { shown = !shown }) {
                    Text(stringResource(if (shown) R.string.hide_password else R.string.show_password))
                }
            },
            modifier = Modifier.fillMaxWidth(),
        )
        ProblemText(screen.problem)
        Button(onClick = { go() }, enabled = !screen.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(if (screen.busy) R.string.loading else R.string.sign_in))
        }
        TextButton(onClick = { session.pairWithAnother(address) }, enabled = !screen.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.pair_open))
        }
        // Made and set anew on the server's page, in the browser: it may ask for proof that somebody is no machine.
        val links = LocalUriHandler.current
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            TextButton(onClick = { session.accountPageOf(address, AccountPage.REGISTER)?.let(links::openUri) }, enabled = !screen.busy) {
                Text(stringResource(R.string.create_account))
            }
            TextButton(onClick = { session.accountPageOf(address, AccountPage.FORGOT)?.let(links::openUri) }, enabled = !screen.busy) {
                Text(stringResource(R.string.forgot_password))
            }
        }
    }
}

@Composable
fun CodeScreen(scope: CoroutineScope, session: Session, screen: Screen.Code) {
    var code by rememberSaveable { mutableStateOf("") }
    val go = { if (!screen.busy) scope.launch { session.secondStep(code) } }
    Form {
        OutlinedTextField(
            value = code,
            onValueChange = { code = it.take(32) },
            label = { Text(stringResource(R.string.two_factor_code)) },
            singleLine = true,
            enabled = !screen.busy,
            // An app's code or a recovery code: both are typed as they are.
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(onGo = { go() }),
            modifier = Modifier.fillMaxWidth(),
        )
        ProblemText(screen.problem)
        Button(onClick = { go() }, enabled = !screen.busy && code.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.verify))
        }
        TextButton(onClick = { session.backToSignIn() }, enabled = !screen.busy) {
            Text(stringResource(R.string.back))
        }
    }
}
