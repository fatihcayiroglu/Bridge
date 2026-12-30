package com.bridge.mobile.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.Paired
import com.bridge.mobile.LetIn
import com.bridge.mobile.Screen
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * The code as squares: dark on white whatever the theme, with the quiet border a reader needs. VoiceOver and TalkBack
 * read the letters beside it instead.
 */
@Composable
private fun Squares(rows: List<String>) {
    val n = rows.size
    Canvas(
        Modifier
            .widthIn(max = 280.dp)
            .fillMaxWidth()
            .aspectRatio(1f)
            .background(Color.White)
            .padding(16.dp)
            .clearAndSetSemantics {},
    ) {
        val cell = size.width / n
        rows.forEachIndexed { y, row ->
            row.forEachIndexed { x, c ->
                if (c == '1') drawRect(Color.Black, Offset(x * cell, y * cell), Size(cell + 0.5f, cell + 0.5f))
            }
        }
    }
}

/** A new device: its code, until another device lets it in. */
@Composable
fun PairScreen(session: Session, screen: Screen.Pair) {
    Column(
        Modifier
            .fillMaxSize()
            .safeDrawingPadding()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(stringResource(R.string.pair_open), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
        val offer = screen.offer
        val problem = screen.problem
        val ended = screen.ended
        when {
            problem != null -> Text(problem.pairText(), color = MaterialTheme.colorScheme.error)
            offer == null -> Text(stringResource(R.string.pair_getting))
            ended != null -> Text(
                stringResource(if (ended is Paired.Refused) R.string.pair_refused else R.string.pair_over),
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
            else -> {
                Text(stringResource(R.string.pair_help), style = MaterialTheme.typography.bodyMedium)
                Squares(offer.rows)
                Text(offer.code, style = MaterialTheme.typography.headlineMedium.copy(fontFamily = FontFamily.Monospace))
                Text(
                    stringResource(if (screen.read) R.string.pair_seen else R.string.pair_waiting),
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
        }
        if (ended != null || problem != null) {
            Button(onClick = { session.pairWithAnother(screen.address) }) { Text(stringResource(R.string.pair_again)) }
        }
        TextButton(onClick = { session.stopPairing() }) { Text(stringResource(R.string.back)) }
    }
}

/** A signed-in device lets a new one in, after the password again. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LetInScreen(scope: CoroutineScope, session: Session, back: () -> Unit) {
    val state by session.letIn.collectAsStateWithLifecycle()
    var code by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var second by rememberSaveable { mutableStateOf("") }
    val leave = {
        session.letInAgain()
        back()
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(stringResource(R.string.pair_enter)) },
                navigationIcon = {
                    IconButton(onClick = leave) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.back))
                    }
                },
            )
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val ask = state.ask
            val done = state.done
            when {
                done != null && ask != null -> {
                    val words = if (done == LetIn.Done.Allowed) {
                        stringResource(R.string.pair_allowed, ask.client())
                    } else {
                        stringResource(R.string.pair_refused_here)
                    }
                    Text(words, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    Button(onClick = leave) { Text(stringResource(R.string.back)) }
                }
                ask == null -> {
                    Text(stringResource(R.string.pair_enter_help))
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it.take(200) },
                        label = { Text(stringResource(R.string.pair_code)) },
                        singleLine = true,
                        enabled = !state.busy,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Go, autoCorrectEnabled = false),
                        keyboardActions = KeyboardActions(onGo = { scope.launch { session.pairLook(code) } }),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    state.problem?.let { Text(it.pairText(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
                    Button(onClick = { scope.launch { session.pairLook(code) } }, enabled = !state.busy && code.isNotBlank()) {
                        Text(stringResource(R.string.verify))
                    }
                }
                else -> {
                    Text(stringResource(R.string.pair_ask_title), style = MaterialTheme.typography.titleLarge, modifier = Modifier.semantics { heading() })
                    Text(stringResource(R.string.pair_ask, ask.client()))
                    Text(stringResource(R.string.pair_ask_only, ask.code))
                    if (ask.otherNetwork) Text(stringResource(R.string.pair_other_network), color = MaterialTheme.colorScheme.error)
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it },
                        label = { Text(stringResource(R.string.password)) },
                        singleLine = true,
                        enabled = !state.busy,
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (state.secondFactor) {
                        OutlinedTextField(
                            value = second,
                            onValueChange = { second = it.take(32) },
                            label = { Text(stringResource(R.string.two_factor_code)) },
                            singleLine = true,
                            enabled = !state.busy,
                            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    state.problem?.let { Text(it.pairText(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
                    // Refusing is as easy to reach as allowing, and comes first.
                    OutlinedButton(onClick = { scope.launch { session.pairRefuse() } }, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.pair_refuse))
                    }
                    Button(
                        onClick = { scope.launch { session.pairAllow(password, second.ifBlank { null }) } },
                        enabled = !state.busy && (password.isNotEmpty() || second.isNotBlank()),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(stringResource(R.string.pair_allow))
                    }
                }
            }
        }
    }
}
