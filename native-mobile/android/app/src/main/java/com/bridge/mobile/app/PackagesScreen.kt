package com.bridge.mobile.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.PackageRow
import com.bridge.core.PackageView
import com.bridge.core.PackageWhole
import com.bridge.mobile.Problem
import com.bridge.mobile.Session
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val KINDS = listOf("theme" to R.string.pkg_kind_theme, "game" to R.string.pkg_kind_game, "template" to R.string.pkg_kind_template)

/**
 * The packages of the marketplace (A13): themes, games and community templates. A package is looked into on the
 * phone before anybody is asked: its file is checked against the publisher's key and what it asks to be allowed is
 * shown. Installing agrees to exactly that, after a question that names it; a publisher's new key is agreed to by
 * itself. A template makes a community. Themes and games are used in Bridge on the web and the computer.
 */
@Composable
fun PackagesScreen(session: Session, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var kind by remember { mutableStateOf("theme") }
    var category by remember { mutableStateOf("") }
    var categories by remember { mutableStateOf<List<String>>(emptyList()) }
    var words by remember { mutableStateOf("") }
    var rows by remember { mutableStateOf<List<PackageRow>?>(null) }
    var total by remember { mutableStateOf(0uL) }
    var more by remember { mutableStateOf(false) }
    var open by remember { mutableStateOf<PackageView?>(null) }
    LaunchedEffect(kind) { categories = session.packageCategories(kind).orEmpty() }
    LaunchedEffect(kind, category, words) {
        // Typing on cancels this one: the shelf is asked once the words rest.
        if (words.isNotEmpty()) delay(300)
        val shelf = session.packages(kind, words, category)
        rows = shelf?.rows ?: rows
        total = shelf?.total ?: 0uL
        more = shelf?.more ?: false
    }
    val shown = open
    if (shown != null) {
        PackageDetail(session, shown, changed = { next -> open = next }, back = {
            open = null
            scope.launch { session.packages(kind, words, category)?.let { rows = it.rows; total = it.total; more = it.more } }
        })
        return
    }
    Scaffold(topBar = { Bar(stringResource(R.string.pkg_title), back, session) }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            problem?.let {
                Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
            Row(Modifier.padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                KINDS.forEach { (name, label) ->
                    FilterChip(selected = kind == name, onClick = { kind = name; category = ""; rows = null }, label = { Text(stringResource(label)) })
                }
            }
            if (categories.isNotEmpty()) {
                Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = category.isEmpty(), onClick = { category = ""; rows = null }, label = { Text(stringResource(R.string.pkg_all_categories)) })
                    categories.forEach { one ->
                        FilterChip(selected = category == one, onClick = { category = one; rows = null }, label = { Text(categoryWords(one)) })
                    }
                }
            }
            OutlinedTextField(
                value = words,
                onValueChange = { words = it },
                label = { Text(stringResource(R.string.pkg_search)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            )
            val list = rows
            when {
                list == null -> Text(stringResource(R.string.loading), modifier = Modifier.padding(16.dp))
                list.isEmpty() -> Text(stringResource(R.string.pkg_none), modifier = Modifier.padding(16.dp))
                else -> LazyColumn(contentPadding = PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(list, key = { it.id }) { row ->
                        PackageCard(row) { scope.launch { session.packageOf(row.id)?.let { open = it } } }
                    }
                    if (more) item {
                        OutlinedButton(onClick = {
                            scope.launch {
                                session.packages(kind, words, category, list.size.toULong())?.let { rows = list + it.rows; total = it.total; more = it.more }
                            }
                        }) { Text(stringResource(R.string.pkg_more, list.size.toString(), total.toString())) }
                    }
                }
            }
        }
    }
}

@Composable
private fun PackageCard(row: PackageRow, look: () -> Unit) {
    Card(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = look)) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(row.name, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
            Text(stringResource(R.string.pkg_by, row.by), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (row.summary.isNotEmpty()) Text(row.summary)
            if (row.mine) Text(stringResource(R.string.pkg_installed), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
            row.stopped.firstOrNull()?.let { Text(halt(it, null), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
private fun PackageDetail(session: Session, shown: PackageView, changed: (PackageView) -> Unit, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var asking by remember(shown.id) { mutableStateOf(false) }
    var naming by remember(shown.id) { mutableStateOf(false) }
    var name by remember(shown.id) { mutableStateOf("") }
    var made by remember(shown.id) { mutableStateOf(false) }
    val rekeyed = problem?.problem == Problem.Refused && problem?.code == "PUBLISHER_KEY_CHANGED"
    val install = { newKey: Boolean -> scope.launch { session.installPackage(shown, newKey)?.let(changed) } }
    Scaffold(topBar = { Bar(shown.name, back, session) }) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).padding(16.dp).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            problem?.takeIf { !rekeyed }?.let {
                val words = it.code?.let { code -> refusal(code) } ?: it.text()
                Text(words, color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
            if (made) Text(stringResource(R.string.pkg_created), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            Text(stringResource(R.string.pkg_by, shown.by), style = MaterialTheme.typography.labelLarge)
            Text(
                shown.domain?.takeIf { shown.verified }?.let { stringResource(R.string.pkg_verified, it) } ?: stringResource(R.string.pkg_not_verified),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (shown.summary.isNotEmpty()) Text(shown.summary)
            Text(
                when (shown.whole) {
                    PackageWhole.WHOLE -> stringResource(R.string.pkg_whole)
                    PackageWhole.CHANGED -> stringResource(R.string.pkg_changed)
                    PackageWhole.UNKNOWN -> stringResource(R.string.pkg_unchecked)
                },
                color = if (shown.whole == PackageWhole.WHOLE) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.error,
            )
            Text(stringResource(R.string.pkg_wants), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
            if (shown.asks.isEmpty()) Text(stringResource(R.string.pkg_wants_nothing))
            shown.asks.forEach { Text("• " + permission(it)) }
            shown.halted?.let { Text(halt(it, shown.reason), color = MaterialTheme.colorScheme.error) }
            shown.description?.takeIf { it.isNotBlank() }?.let { Text(it) }
            if (shown.kind != "template") Text(stringResource(R.string.pkg_elsewhere), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            val mine = shown.mine
            when {
                shown.kind == "template" -> Button(onClick = { naming = true }, enabled = shown.halted == null) { Text(stringResource(R.string.pkg_use_template)) }
                mine != null -> {
                    Text(stringResource(R.string.pkg_installed), color = MaterialTheme.colorScheme.primary)
                    mine.blocked?.let { Text(stringResource(R.string.pkg_blocked, it), color = MaterialTheme.colorScheme.error) }
                    OutlinedButton(onClick = { scope.launch { session.removePackage(shown)?.let(changed) } }) { Text(stringResource(R.string.pkg_remove)) }
                }
                else -> Button(onClick = { asking = true }, enabled = shown.halted == null) { Text(stringResource(R.string.pkg_install)) }
            }
        }
    }
    if (asking) {
        AlertDialog(
            onDismissRequest = { asking = false },
            title = { Text(shown.name) },
            text = {
                Text(if (shown.asks.isEmpty()) stringResource(R.string.pkg_wants_nothing) else stringResource(R.string.pkg_wants) + ": " + shown.asks.map { permission(it) }.joinToString(", "))
            },
            confirmButton = { TextButton(onClick = { asking = false; install(false) }) { Text(stringResource(R.string.pkg_install)) } },
            dismissButton = { TextButton(onClick = { asking = false }) { Text(stringResource(R.string.close)) } },
        )
    }
    if (rekeyed) {
        // Somebody else may have taken the publisher's place: the new key is agreed to by itself, never on the way.
        AlertDialog(
            onDismissRequest = { session.clearProblem() },
            title = { Text(stringResource(R.string.pkg_key_changed)) },
            text = { Text(stringResource(R.string.pkg_key_changed_about)) },
            confirmButton = { TextButton(onClick = { session.clearProblem(); install(true) }) { Text(stringResource(R.string.pkg_accept_key)) } },
            dismissButton = { TextButton(onClick = { session.clearProblem() }) { Text(stringResource(R.string.close)) } },
        )
    }
    if (naming) {
        AlertDialog(
            onDismissRequest = { naming = false },
            title = { Text(stringResource(R.string.pkg_use_template)) },
            text = {
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text(stringResource(R.string.pkg_community_name)) }, singleLine = true)
            },
            confirmButton = {
                TextButton(enabled = name.isNotBlank(), onClick = {
                    naming = false
                    scope.launch { made = session.useTemplate(shown, name) }
                }) { Text(stringResource(R.string.pkg_use_template)) }
            },
            dismissButton = { TextButton(onClick = { naming = false }) { Text(stringResource(R.string.close)) } },
        )
    }
}

/** What a package asks to be allowed, in words; one the phone does not know is named as the server names it. */
@Composable
private fun permission(name: String): String = when (name) {
    "messages:read" -> stringResource(R.string.pkg_perm_messages_read)
    "messages:send" -> stringResource(R.string.pkg_perm_messages_send)
    "messages:delete" -> stringResource(R.string.pkg_perm_messages_delete)
    "members:read" -> stringResource(R.string.pkg_perm_members_read)
    "roles:assign" -> stringResource(R.string.pkg_perm_roles_assign)
    "presence:write" -> stringResource(R.string.pkg_perm_presence_write)
    "voice:party" -> stringResource(R.string.pkg_perm_voice_party)
    else -> stringResource(R.string.pkg_perm_unknown, name)
}

/** Why a package must not be installed here, from the phone's own check or the server's reasons. */
@Composable
private fun halt(why: String, reason: String?): String = when (why) {
    "PACKAGE_STOPPED" -> stringResource(R.string.pkg_blocked, reason.orEmpty())
    "NOT_WHAT_WAS_SIGNED" -> stringResource(R.string.pkg_changed)
    "NOT_CHECKED" -> stringResource(R.string.pkg_unchecked)
    "NEEDS_COMMUNITY" -> stringResource(R.string.pkg_needs_community)
    "games_off" -> stringResource(R.string.pkg_games_off)
    "needs_newer_bridge" -> stringResource(R.string.pkg_newer_bridge)
    "needs_older_bridge", "unknown_server_version" -> stringResource(R.string.pkg_older_bridge)
    "other_client" -> stringResource(R.string.pkg_only_browser)
    else -> why
}

/** What the server or the phone refused about a package, in words; null for any other refusal. */
@Composable
private fun refusal(code: String): String? = when (code) {
    "NOT_AVAILABLE", "NOT_INSTALLABLE", "INCOMPATIBLE" -> stringResource(R.string.pkg_not_available)
    "NOT_WHAT_WAS_SIGNED" -> stringResource(R.string.pkg_changed)
    "TOO_MANY" -> stringResource(R.string.pkg_too_many)
    "OLDER_VERSION" -> stringResource(R.string.pkg_older_version)
    else -> null
}

/** A category in words; one the phone does not know is named as the server names it. */
@Composable
private fun categoryWords(name: String): String = when (name) {
    "dark" -> stringResource(R.string.pkg_cat_dark)
    "light" -> stringResource(R.string.pkg_cat_light)
    "contrast" -> stringResource(R.string.pkg_cat_contrast)
    "colorful" -> stringResource(R.string.pkg_cat_colorful)
    "minimal" -> stringResource(R.string.pkg_cat_minimal)
    "other" -> stringResource(R.string.pkg_cat_other)
    "moderation" -> stringResource(R.string.pkg_cat_moderation)
    "welcome" -> stringResource(R.string.pkg_cat_welcome)
    "fun" -> stringResource(R.string.pkg_cat_fun)
    "tools" -> stringResource(R.string.pkg_cat_tools)
    "integration" -> stringResource(R.string.pkg_cat_integration)
    "action" -> stringResource(R.string.pkg_cat_action)
    "adventure" -> stringResource(R.string.pkg_cat_adventure)
    "board" -> stringResource(R.string.pkg_cat_board)
    "cards" -> stringResource(R.string.pkg_cat_cards)
    "puzzle" -> stringResource(R.string.pkg_cat_puzzle)
    "racing" -> stringResource(R.string.pkg_cat_racing)
    "role" -> stringResource(R.string.pkg_cat_role)
    "simulation" -> stringResource(R.string.pkg_cat_simulation)
    "sports" -> stringResource(R.string.pkg_cat_sports)
    "strategy" -> stringResource(R.string.pkg_cat_strategy)
    "community" -> stringResource(R.string.pkg_cat_community)
    "gaming" -> stringResource(R.string.pkg_cat_gaming)
    "education" -> stringResource(R.string.pkg_cat_education)
    "work" -> stringResource(R.string.pkg_cat_work)
    "creative" -> stringResource(R.string.pkg_cat_creative)
    "technology" -> stringResource(R.string.pkg_cat_technology)
    else -> name
}
