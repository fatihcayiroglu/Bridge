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
    Problem.Sealed -> stringResource(R.string.keys_elsewhere)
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
