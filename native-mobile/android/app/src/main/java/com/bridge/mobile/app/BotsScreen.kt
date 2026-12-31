package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.BotRow
import com.bridge.mobile.Session
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The catalog's bots for a community (A13): what each asks to be allowed is shown, and adding one agrees to exactly
 * that, after a question that names it. Making bots and the packages of the marketplace stay on the web and the
 * desktop.
 */
@Composable
fun BotsScreen(session: Session, serverId: String, name: String, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var bots by remember(serverId) { mutableStateOf<List<BotRow>?>(null) }
    var loaded by remember(serverId) { mutableStateOf(false) }
    var words by remember(serverId) { mutableStateOf("") }
    var asking by remember(serverId) { mutableStateOf<BotRow?>(null) }
    LaunchedEffect(serverId, words) {
        // Typing on cancels this one: the catalog is asked once the words rest.
        if (words.isNotEmpty()) delay(300)
        bots = session.bots(serverId, words)
        loaded = true
    }
    Scaffold(topBar = { Bar("${stringResource(R.string.bots_listed)} · $name", back, session) }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            problem?.let {
                Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
            OutlinedTextField(
                value = words,
                onValueChange = { words = it },
                label = { Text(stringResource(R.string.search_field)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            )
            val shown = bots
            when {
                !loaded -> Text(stringResource(R.string.loading), modifier = Modifier.padding(16.dp))
                shown != null && shown.isEmpty() -> Text(stringResource(R.string.bots_none), modifier = Modifier.padding(16.dp))
                shown != null -> LazyColumn(
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(shown, key = { it.id }) { bot ->
                        BotCard(bot, add = { asking = bot }) {
                            scope.launch { session.removeBot(serverId, bot.id)?.let { bots = it } }
                        }
                    }
                }
            }
        }
    }
    asking?.let { bot ->
        val asks = asked(bot)
        AlertDialog(
            onDismissRequest = { asking = null },
            title = { Text(stringResource(R.string.bot_add)) },
            text = { Text(stringResource(R.string.bot_add_ask, bot.name, asks)) },
            confirmButton = {
                TextButton(onClick = {
                    asking = null
                    scope.launch { session.addBot(serverId, bot)?.let { bots = it } }
                }) { Text(stringResource(R.string.bot_add)) }
            },
            dismissButton = { TextButton(onClick = { asking = null }) { Text(stringResource(R.string.close)) } },
        )
    }
}

/** What a bot asks to be allowed, in words; one the phone does not know is named as the server names it. */
@Composable
private fun asked(bot: BotRow): String = bot.asks.map {
    when (it) {
        "commands" -> stringResource(R.string.bot_scope_commands)
        "messages:reply" -> stringResource(R.string.bot_scope_reply)
        else -> it
    }
}.joinToString(", ")

@Composable
private fun BotCard(bot: BotRow, add: () -> Unit, remove: () -> Unit) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(bot.name, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
            Text(bot.author, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (bot.about.isNotEmpty()) Text(bot.about)
            Text(asked(bot), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (bot.here) {
                OutlinedButton(onClick = remove) { Text(stringResource(R.string.bot_remove)) }
            } else if (bot.mayAdd) {
                OutlinedButton(onClick = add) { Text(stringResource(R.string.bot_add)) }
            }
        }
    }
}
