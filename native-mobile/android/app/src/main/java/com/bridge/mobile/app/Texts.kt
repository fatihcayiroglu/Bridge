package com.bridge.mobile.app

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.bridge.core.Link
import com.bridge.mobile.Problem
import com.bridge.mobile.Shown

/** What a problem says, in the person's language. Never the server's own words. */
@Composable
fun Shown.text(): String = when (problem) {
    Problem.BadAddress -> stringResource(R.string.address_bad)
    Problem.AddressPlain -> stringResource(R.string.address_plain)
    Problem.Offline -> stringResource(R.string.server_unreachable)
    Problem.WrongPassword -> stringResource(R.string.wrong_credentials)
    Problem.WrongCode -> stringResource(R.string.wrong_code)
    Problem.CodeExpired -> stringResource(R.string.code_expired)
    Problem.Unverified -> stringResource(R.string.unverified)
    Problem.Wait -> stringResource(R.string.too_many, (seconds ?: 60L).toString())
    Problem.SignedOut -> stringResource(R.string.session_ended)
    Problem.VaultClosed -> stringResource(R.string.vault_closed)
    Problem.NotAllowed -> stringResource(R.string.not_allowed)
    Problem.Gone -> stringResource(R.string.gone)
    Problem.TooLong -> stringResource(R.string.too_long)
    Problem.Sealed -> stringResource(R.string.sealed_not_sent)
    Problem.SecondFactor -> stringResource(R.string.second_factor)
    Problem.Refused -> stringResource(R.string.refused, code.orEmpty())
    Problem.Unexpected -> stringResource(R.string.unexpected)
    Problem.Missing -> stringResource(R.string.sign_in_missing)
}

@Composable
fun Link.text(): String? = when (this) {
    Link.ONLINE -> null
    Link.CONNECTING -> stringResource(R.string.connecting)
    Link.OFFLINE -> stringResource(R.string.offline_waiting)
    Link.RESTING -> null
}

/** Which program asks to be let in, as the desktop calls it: Bridge's own apps in words, a browser by its name. */
@Composable
fun com.bridge.core.PairAsk.client(): String {
    val name = when (app) {
        "desktop" -> stringResource(R.string.session_desktop)
        "mobile" -> stringResource(R.string.session_mobile)
        "unknown" -> stringResource(R.string.session_unknown)
        else -> app
    }
    return if (system.isEmpty()) name else "$name · $system"
}

/** A problem of letting a device in, where the server's refusals have words of their own. */
@Composable
fun Shown.pairText(): String = when {
    problem == Problem.Gone -> stringResource(R.string.pair_unknown)
    problem == Problem.Offline -> stringResource(R.string.pair_lost)
    code == "PAIRING_TAKEN" -> stringResource(R.string.pair_taken)
    code == "PAIRING_SIGN_IN_AGAIN" -> stringResource(R.string.pair_sign_in_again)
    else -> text()
}
