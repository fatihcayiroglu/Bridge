package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.bridge.core.Place
import com.bridge.core.SealedStanding
import com.bridge.core.SealedTrouble
import com.bridge.core.SealedTrust
import com.bridge.core.TalkView
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** The words of the steps of encrypted conversations that went wrong. */
@Composable
fun SealedTrouble.text(): String = stringResource(
    when (this) {
        SealedTrouble.STORE -> R.string.sealed_store_failed
        SealedTrouble.NOT_REACHED -> R.string.server_unreachable
        SealedTrouble.NOBODY_READY -> R.string.sealed_nobody_ready
        SealedTrouble.CODE_CHANGED -> R.string.sealed_code_changed
        SealedTrouble.NO_SUCH_DEVICE -> R.string.sealed_no_such_device
        SealedTrouble.NOTHING_TO_SHARE -> R.string.sealed_nothing_to_share
        SealedTrouble.NOT_DONE -> R.string.sealed_not_open
    },
)

/**
 * What an encrypted conversation shows below its lines on this phone (ADR-0016): the composer when this phone takes
 * part, otherwise why not and the one step that helps. Nothing is ever sent readable instead.
 */
@Composable
fun SealedFoot(scope: CoroutineScope, session: Session, place: Place, talk: TalkView, composer: @Composable () -> Unit) {
    var trouble by remember(place) { mutableStateOf<SealedTrouble?>(null) }
    var code by remember(place) { mutableStateOf<String?>(null) }
    var trust by remember(place) { mutableStateOf<SealedTrust?>(null) }
    val standing = talk.standing
    LaunchedEffect(place, standing) {
        if (standing == SealedStanding.OUTSIDE) code = session.sealedCode()
        if (place is Place.Direct && standing == SealedStanding.ACTIVE) trust = session.sealedTrust(place)
    }
    Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        trouble?.let { Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
        when (standing) {
            null -> Text(stringResource(R.string.keys_elsewhere), color = MaterialTheme.colorScheme.onSurfaceVariant)
            SealedStanding.OUTSIDE -> {
                Text(stringResource(R.string.sealed_outside), color = MaterialTheme.colorScheme.onSurfaceVariant)
                code?.let {
                    Text(stringResource(R.string.sealed_this_device), style = MaterialTheme.typography.labelMedium)
                    Text(it, style = MaterialTheme.typography.titleMedium)
                }
            }
            SealedStanding.STOPPED, SealedStanding.BEHIND -> {
                Text(stringResource(if (standing == SealedStanding.STOPPED) R.string.sealed_stopped else R.string.sealed_behind))
                OutlinedButton(onClick = { scope.launch { trouble = session.sealedRestart(place) } }) { Text(stringResource(R.string.sealed_restart)) }
            }
            SealedStanding.REPLACED -> {
                Text(stringResource(R.string.sealed_replaced))
                OutlinedButton(onClick = { scope.launch { session.sealedRejoin(place) } }) { Text(stringResource(R.string.sealed_rejoin)) }
            }
            SealedStanding.ACTIVE, SealedStanding.PLAIN -> {
                if (trust == SealedTrust.CHANGED) {
                    Text(stringResource(R.string.sealed_keys_changed), color = MaterialTheme.colorScheme.error)
                } else if (standing == SealedStanding.ACTIVE) {
                    Text(stringResource(R.string.sealed_on), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                composer()
            }
        }
    }
}

/** Turning encryption on in a conversation of two: what it means first, and only for good after a second press. */
@Composable
fun BeginSealedDialog(scope: CoroutineScope, session: Session, place: Place, done: () -> Unit) {
    var trouble by remember(place) { mutableStateOf<SealedTrouble?>(null) }
    var busy by remember(place) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = done,
        title = { Text(stringResource(R.string.sealed_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.sealed_about))
                Text(stringResource(R.string.sealed_meta), style = MaterialTheme.typography.bodySmall)
                trouble?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            Button(enabled = !busy, onClick = {
                busy = true
                scope.launch {
                    val failed = session.sealedBegin(place)
                    busy = false
                    if (failed == null) done() else trouble = failed
                }
            }) { Text(stringResource(R.string.sealed_confirm)) }
        },
        dismissButton = { TextButton(onClick = done) { Text(stringResource(R.string.cancel)) } },
    )
}

/** The safety code of a conversation of two, to compare in person or by phone. */
@Composable
fun SafetyCodeDialog(scope: CoroutineScope, session: Session, place: Place, name: String, done: () -> Unit) {
    var code by remember(place) { mutableStateOf<String?>(null) }
    var trust by remember(place) { mutableStateOf<SealedTrust?>(null) }
    var trouble by remember(place) { mutableStateOf<SealedTrouble?>(null) }
    LaunchedEffect(place) {
        code = session.safetyCode(place)
        trust = session.sealedTrust(place)
    }
    AlertDialog(
        onDismissRequest = done,
        title = { Text(stringResource(R.string.sealed_code_with, name)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.sealed_compare))
                code?.let { Text(it, style = MaterialTheme.typography.titleMedium) }
                Text(stringResource(if (trust == SealedTrust.VERIFIED) R.string.sealed_verified else R.string.sealed_unverified), style = MaterialTheme.typography.labelMedium)
                if (trust == SealedTrust.CHANGED) Text(stringResource(R.string.sealed_keys_changed), color = MaterialTheme.colorScheme.error)
                trouble?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            val shown = code
            Button(enabled = shown != null && trust != SealedTrust.VERIFIED, onClick = {
                scope.launch {
                    trouble = session.sealedDecide(place, shown.orEmpty(), true)
                    trust = session.sealedTrust(place)
                }
            }) { Text(stringResource(R.string.sealed_same)) }
        },
        dismissButton = {
            if (trust == SealedTrust.CHANGED) {
                TextButton(onClick = {
                    scope.launch {
                        trouble = session.sealedDecide(place, code.orEmpty(), false)
                        trust = session.sealedTrust(place)
                    }
                }) { Text(stringResource(R.string.sealed_go_on)) }
            } else {
                TextButton(onClick = done) { Text(stringResource(R.string.back)) }
            }
        },
    )
}

/** Lets another device of the person into the encrypted conversations here, by the code it shows. */
@Composable
fun AdmitDialog(scope: CoroutineScope, session: Session, done: () -> Unit) {
    var code by remember { mutableStateOf("") }
    var trouble by remember { mutableStateOf<SealedTrouble?>(null) }
    var admitted by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = done,
        title = { Text(stringResource(R.string.sealed_admit)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (admitted) {
                    Text(stringResource(R.string.sealed_admitted), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                } else {
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it.take(64) },
                        label = { Text(stringResource(R.string.sealed_admit_about)) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                trouble?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            if (admitted) {
                Button(onClick = done) { Text(stringResource(R.string.back)) }
            } else {
                Button(enabled = code.isNotBlank(), onClick = {
                    scope.launch {
                        val failed = session.sealedAdmit(code)
                        if (failed == null) admitted = true else trouble = failed
                    }
                }) { Text(stringResource(R.string.sealed_admit)) }
            }
        },
        dismissButton = { if (!admitted) TextButton(onClick = done) { Text(stringResource(R.string.cancel)) } },
    )
}
