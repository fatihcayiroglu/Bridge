package com.bridge.mobile

import com.bridge.core.Trouble

/**
 * What went wrong, as a screen says it. Each one is a text of the catalogue (native-mobile/strings.map); nothing the
 * server wrote is shown as it is.
 */
enum class Problem {
    BadAddress,
    AddressPlain,
    Offline,
    WrongPassword,
    WrongCode,
    CodeExpired,
    Unverified,
    Wait,
    SignedOut,
    VaultClosed,
    NotAllowed,
    Gone,
    TooLong,
    Sealed,
    SecondFactor,
    Refused,
    Unexpected,
    Missing,
}

/** A [Problem] with what its text needs: the seconds to wait, the code of a refusal. */
data class Shown(val problem: Problem, val seconds: Long? = null, val code: String? = null)

/** For the screen. A [Throwable] that is not the core's is [Problem.Unexpected] and is never shown in its own words. */
fun Throwable.shown(): Shown = when (this) {
    is Trouble.BadAddress -> Shown(Problem.BadAddress)
    is Trouble.Offline -> Shown(Problem.Offline)
    is Trouble.WrongPassword -> Shown(Problem.WrongPassword)
    is Trouble.WrongCode -> Shown(Problem.WrongCode)
    is Trouble.CodeExpired -> Shown(Problem.CodeExpired)
    is Trouble.Unverified -> Shown(Problem.Unverified)
    is Trouble.Wait -> Shown(Problem.Wait, seconds = seconds.toLong())
    is Trouble.SignedOut -> Shown(Problem.SignedOut)
    is Trouble.VaultClosed -> Shown(Problem.VaultClosed)
    is Trouble.NotAllowed -> Shown(Problem.NotAllowed)
    is Trouble.Gone -> Shown(Problem.Gone)
    is Trouble.TooLong -> Shown(Problem.TooLong)
    is Trouble.Sealed -> Shown(Problem.Sealed)
    is Trouble.SecondFactor -> Shown(Problem.SecondFactor)
    is Trouble.Refused -> Shown(Problem.Refused, code = code.take(64))
    is Trouble.Unexpected -> Shown(Problem.Unexpected)
    else -> Shown(Problem.Unexpected)
}

/** An address that is refused because it is not encrypted says so, rather than that it is no address. */
fun addressProblem(typed: String, refused: Throwable): Shown =
    if (refused is Trouble.BadAddress && typed.trim().lowercase().startsWith("http://")) {
        Shown(Problem.AddressPlain)
    } else {
        refused.shown()
    }
