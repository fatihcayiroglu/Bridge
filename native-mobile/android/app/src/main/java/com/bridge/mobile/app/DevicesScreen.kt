package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.SessionRow
import com.bridge.mobile.Devices
import com.bridge.mobile.Problem
import com.bridge.mobile.Session
import com.bridge.mobile.Shown
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Where this account is signed in, which sessions are the person's own devices, and ending the others (the desktop's
 * Sessions page). Ending asks once more on the screen; marking asks for the password again, as on the desktop.
 */
@Composable
fun DevicesScreen(scope: CoroutineScope, session: Session, back: () -> Unit) {
    val state by session.devices.collectAsStateWithLifecycle()
    var ending by remember { mutableStateOf<Ending?>(null) }
    var admitting by remember { mutableStateOf(false) }
    var sealedCode by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        session.loadDevices()
        sealedCode = session.sealedCode()
    }

    Scaffold(topBar = { Bar(stringResource(R.string.sessions), back, session) }) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val view = state.view
            state.done?.let { Text(it.words(), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
            if (state.marking == null) state.problem?.let { ProblemLine(it) }
            if (view != null && view.known) {
                Text(stringResource(R.string.sessions_unsure), color = MaterialTheme.colorScheme.onSurfaceVariant)
                val others = view.sessions.any { !it.current }
                if (others) {
                    OutlinedButton(onClick = { ending = Ending.Others }, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.sessions_end_others))
                    }
                }
                // Only where some are marked: otherwise it would end the same ones as the button before it.
                if (view.sessions.any { it.trusted } && view.unmarkedOthers > 0u) {
                    OutlinedButton(onClick = { ending = Ending.Unmarked }, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.sessions_end_unmarked))
                    }
                }
                OutlinedButton(onClick = { ending = Ending.Everywhere }, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(R.string.sign_out_everywhere))
                }
                Text(stringResource(R.string.device_mark_hint), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                view.sessions.forEach { row ->
                    SessionCard(
                        row,
                        busy = state.busy,
                        end = { ending = Ending.One(row) },
                        mark = { session.beginMark(row.id) },
                        unmark = { scope.launch { session.unmarkDevice(row.id) } },
                    )
                }
            }
            // The encrypted conversations of this phone: its own code, and letting another device of the person in.
            sealedCode?.let { code ->
                Text(stringResource(R.string.sealed_title), style = MaterialTheme.typography.titleMedium)
                Text(stringResource(R.string.sealed_this_device), style = MaterialTheme.typography.labelMedium)
                Text(code, style = MaterialTheme.typography.titleMedium)
                OutlinedButton(onClick = { admitting = true }, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.sealed_admit)) }
            }
        }
    }

    if (admitting) AdmitDialog(scope, session) { admitting = false }

    ending?.let { what ->
        AlertDialog(
            onDismissRequest = { ending = null },
            text = {
                Text(
                    when (what) {
                        is Ending.One -> "${what.row.label()}\n${stringResource(R.string.sessions_unsure)}"
                        Ending.Others -> stringResource(R.string.sessions_end_others)
                        Ending.Unmarked -> stringResource(R.string.sessions_end_unmarked)
                        Ending.Everywhere -> stringResource(R.string.sign_out_everywhere_hint)
                    },
                )
            },
            confirmButton = {
                Button(onClick = {
                    ending = null
                    scope.launch {
                        when (what) {
                            is Ending.One -> session.endDevice(what.row.id)
                            Ending.Others -> session.endOtherDevices(unmarkedOnly = false)
                            Ending.Unmarked -> session.endOtherDevices(unmarkedOnly = true)
                            Ending.Everywhere -> session.signOutEverywhere()
                        }
                    }
                }) { Text(stringResource(R.string.session_end)) }
            },
            dismissButton = { TextButton(onClick = { ending = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }

    if (state.marking != null) MarkDialog(scope, session, state)
}

private sealed interface Ending {
    data class One(val row: SessionRow) : Ending
    data object Others : Ending
    data object Unmarked : Ending
    data object Everywhere : Ending
}

@Composable
private fun SessionCard(row: SessionRow, busy: Boolean, end: () -> Unit, mark: () -> Unit, unmark: () -> Unit) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(row.name.ifEmpty { row.label() }, style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
            if (row.name.isNotEmpty()) Text(row.label(), style = MaterialTheme.typography.bodySmall)
            Text(stringResource(R.string.session_times, at(row.startedAt), at(row.usedAt)), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (row.current) Text(stringResource(R.string.session_this), color = MaterialTheme.colorScheme.primary)
                if (row.trusted) Text(stringResource(R.string.device_mine), color = MaterialTheme.colorScheme.primary)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (row.trusted) {
                    TextButton(onClick = unmark, enabled = !busy) { Text(stringResource(R.string.device_unmark)) }
                } else {
                    TextButton(onClick = mark, enabled = !busy) { Text(stringResource(R.string.device_mark)) }
                }
                // This phone's own session ends by signing out (Settings).
                if (!row.current) TextButton(onClick = end, enabled = !busy) { Text(stringResource(R.string.session_end)) }
            }
        }
    }
}

/** Marks a session as the person's device: a name if they like, and the password again (or a code of the app). */
@Composable
private fun MarkDialog(scope: CoroutineScope, session: Session, state: Devices) {
    var name by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var second by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = { session.cancelMark() },
        title = { Text(stringResource(R.string.step_up_title)) },
        text = {
            Column(Modifier.imePadding(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.device_mark_hint), style = MaterialTheme.typography.bodySmall)
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(80) },
                    label = { Text(stringResource(R.string.device_name)) },
                    singleLine = true,
                    enabled = !state.busy,
                    modifier = Modifier.fillMaxWidth(),
                )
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
                state.problem?.let { ProblemLine(it) }
            }
        },
        confirmButton = {
            Button(
                onClick = { scope.launch { session.markDevice(name, password, second.ifBlank { null }) } },
                enabled = !state.busy && (password.isNotEmpty() || second.isNotBlank()),
            ) { Text(stringResource(R.string.device_mark)) }
        },
        dismissButton = { TextButton(onClick = { session.cancelMark() }) { Text(stringResource(R.string.cancel)) } },
    )
}

@Composable
private fun ProblemLine(shown: Shown) {
    val words = if (shown.problem == Problem.Refused && shown.code == "DEVICE_NAME") stringResource(R.string.device_name_bad) else shown.text()
    Text(words, color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
}

@Composable
private fun Devices.Done.words(): String = stringResource(
    when (this) {
        Devices.Done.Ended -> R.string.session_ended_unsure
        Devices.Done.EndedOthers -> R.string.sessions_ended_others
        Devices.Done.EndedUnmarked -> R.string.sessions_ended_unmarked
        Devices.Done.Marked -> R.string.device_marked
        Devices.Done.Unmarked -> R.string.device_unmarked
    },
)

/** Which program and system, as for a device that asks to be let in. */
@Composable
private fun SessionRow.label(): String {
    val name = when (app) {
        "desktop" -> stringResource(R.string.session_desktop)
        "mobile" -> stringResource(R.string.session_mobile)
        "unknown" -> stringResource(R.string.session_unknown)
        else -> app
    }
    return if (system.isEmpty()) name else "$name · $system"
}

private fun at(millis: Long?): String =
    millis?.let { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it)) } ?: "—"
