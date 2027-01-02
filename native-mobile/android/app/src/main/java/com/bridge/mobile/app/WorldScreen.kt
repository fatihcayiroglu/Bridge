package com.bridge.mobile.app

import android.graphics.Bitmap
import android.provider.Settings
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.CourseRow
import com.bridge.core.GameControl
import com.bridge.core.GameInfo
import com.bridge.core.GamePress
import com.bridge.core.Gesture
import com.bridge.core.LookPart
import com.bridge.core.MatchView
import com.bridge.core.NameTag
import com.bridge.core.PlayNotice
import com.bridge.core.PlayView
import com.bridge.core.ReportWhy
import com.bridge.core.ResultsView
import com.bridge.core.Round
import com.bridge.core.RoundPhase
import com.bridge.core.Stage
import com.bridge.core.TournamentRow
import com.bridge.core.WorldPerson
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import java.util.Locale
import kotlin.math.roundToInt

/** About 30 pictures a second: the server sends ten views, and the core draws smoothly between them. */
private const val FRAME_MS = 33L
/** How long one double tap of a screen reader holds a way. */
private const val STEP_MS = 300L

/** One drawn picture with the names in it and the game's own lines. */
private class Drawn(val image: ImageBitmap, val labels: List<NameTag>, val lines: List<String>)

/**
 * The 3D world of a voice channel and its ten games (D47-01-09). The shared core (rust/bridge-mobile/src/play.rs)
 * walks, plays, reads the server and draws the picture; this shows it and turns presses into what is held.
 */
@Composable
fun WorldScreen(scope: CoroutineScope, session: Session, route: Route.World, back: () -> Unit) {
    val play by session.play.collectAsStateWithLifecycle()
    val problem by session.problem.collectAsStateWithLifecycle()
    LaunchedEffect(route.channelId) {
        session.playLanguage(Locale.getDefault().toLanguageTag())
        session.enterWorld(route.serverId, route.channelId)
    }
    DisposableEffect(route.channelId) {
        onDispose {
            session.hold(0.0, 0.0, false, false)
            session.leaveWorld()
        }
    }
    Scaffold(topBar = { Bar("🔊 " + route.name, back, session) }) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val view = play
            problem?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            view?.notice?.let { notice ->
                Text(
                    notice.text(),
                    color = if (notice == PlayNotice.REPORTED) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            when {
                view == null || view.stage == Stage.OUT -> Button(onClick = { scope.launch { session.enterWorld(route.serverId, route.channelId) } }) {
                    Text(stringResource(R.string.world_enter))
                }
                view.stage == Stage.ENTERING -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.size(24.dp))
                    Text(stringResource(R.string.world_entering))
                }
                view.stage == Stage.WORLD -> {
                    Picture(session)
                    Text(stringResource(R.string.world_people, view.people.toString()))
                    view.heading?.let { Text(stringResource(R.string.world_play, it.title)) }
                    Pad(session)
                    Gestures(session, view)
                    Look(session, view)
                    Others(session, view)
                    Games(session)
                    Results(scope, session, route.serverId)
                    OutlinedButton(onClick = { session.leaveWorld(); back() }) { Text(stringResource(R.string.world_leave)) }
                }
                else -> view.playing?.let { match ->
                    Picture(session)
                    Match(session, match, route.serverId)
                }
            }
        }
    }
}

/** What the avatar does for the others to see, as on the desktop; sitting down is stood up from. */
@Composable
private fun Gestures(session: Session, view: PlayView) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf(Gesture.WAVE to R.string.world_wave, Gesture.CHEER to R.string.world_cheer, Gesture.DANCE to R.string.world_dance)
            .forEach { (one, words) -> OutlinedButton(onClick = { session.gesture(one) }) { Text(stringResource(words)) } }
        if (view.gesture == Gesture.SIT) {
            OutlinedButton(onClick = { session.gesture(Gesture.NONE) }) { Text(stringResource(R.string.world_stand)) }
        } else {
            OutlinedButton(onClick = { session.gesture(Gesture.SIT) }) { Text(stringResource(R.string.world_sit)) }
        }
    }
}

/** The results of the community and this person's own, and the tournaments one may join or leave. */
@Composable
private fun Results(scope: CoroutineScope, session: Session, serverId: String) {
    var results by remember(serverId) { mutableStateOf<ResultsView?>(null) }
    var cups by remember(serverId) { mutableStateOf<List<TournamentRow>?>(null) }
    var shown by rememberSaveable(serverId) { mutableStateOf(false) }
    var leaving by remember(serverId) { mutableStateOf<TournamentRow?>(null) }
    OutlinedButton(onClick = {
        shown = !shown
        if (shown) scope.launch { results = session.gameResults(serverId); cups = session.tournaments(serverId) }
    }) { Text(stringResource(R.string.games_results)) }
    if (!shown) return
    results?.let { all ->
        Text(stringResource(R.string.games_ranking), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
        if (all.standings.isEmpty()) Text(stringResource(R.string.games_nobody_played))
        all.standings.forEachIndexed { i, row ->
            Text(
                stringResource(R.string.games_rank, (i + 1).toString(), row.name, row.won.toString(), row.played.toString()),
                color = if (row.you) MaterialTheme.colorScheme.primary else Color.Unspecified,
            )
        }
        if (all.mine.isNotEmpty()) {
            Text(stringResource(R.string.games_own), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
            all.mine.forEach { g -> Text(stringResource(R.string.games_record, g.title, g.won.toString(), g.played.toString())) }
        }
    }
    cups?.let { rows ->
        Text(stringResource(R.string.cups_title), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
        if (rows.isEmpty()) Text(stringResource(R.string.cup_none))
        rows.forEach { cup ->
            val state = when {
                cup.winner != null -> stringResource(R.string.cup_winner, cup.winner!!)
                cup.round == Round.OPEN -> stringResource(R.string.cup_open, cup.taken.toString(), cup.places.toString())
                else -> stringResource(R.string.cup_running)
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${cup.name} · ${cup.game} · $state", modifier = Modifier.weight(1f))
                if (cup.youInIt && cup.round != Round.ENDED) {
                    TextButton(onClick = { leaving = cup }) { Text(stringResource(R.string.leave)) }
                } else if (cup.round == Round.OPEN && cup.taken < cup.places) {
                    TextButton(onClick = { scope.launch { session.joinTournament(serverId, cup.id)?.let { cups = it } } }) { Text(stringResource(R.string.join)) }
                }
            }
        }
    }
    leaving?.let { cup ->
        AlertDialog(
            onDismissRequest = { leaving = null },
            text = { Text("${stringResource(R.string.cup_leave_ask)} ${cup.name}") },
            confirmButton = {
                TextButton(onClick = {
                    leaving = null
                    scope.launch { session.leaveTournament(serverId, cup.id)?.let { cups = it } }
                }) { Text(stringResource(R.string.leave)) }
            },
            dismissButton = { TextButton(onClick = { leaving = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

/** The avatar's look, one part at a time to its next choice, as on the desktop. */
@Composable
private fun Look(session: Session, view: PlayView) {
    var editing by rememberSaveable { mutableStateOf(false) }
    OutlinedButton(onClick = { editing = !editing }) {
        Text(stringResource(if (editing) R.string.world_look_done else R.string.world_look))
    }
    if (editing) {
        view.look.forEach { choice ->
            val words = when (choice.part) {
                LookPart.SKIN -> R.string.world_part_skin
                LookPart.HAIR -> R.string.world_part_hair
                LookPart.HAIR_COLOR -> R.string.world_part_hair_color
                LookPart.TOP -> R.string.world_part_top
                LookPart.BOTTOM -> R.string.world_part_bottom
                LookPart.HAT -> R.string.world_part_hat
            }
            TextButton(onClick = { session.changeLook(choice.part) }) {
                Text(stringResource(words, choice.chosen.toString(), choice.of.toString()))
            }
        }
    }
}

/** The others here: each can be reported to the moderators, and taken out for a while by whoever may. */
@Composable
private fun Others(session: Session, view: PlayView) {
    var chosen by remember { mutableStateOf<WorldPerson?>(null) }
    view.others.forEach { one ->
        TextButton(onClick = { chosen = one }) { Text(one.name) }
    }
    chosen?.let { one ->
        AlertDialog(
            onDismissRequest = { chosen = null },
            title = { Text(one.name) },
            text = {
                Column {
                    listOf(
                        ReportWhy.HARASSMENT to R.string.world_report_harassment,
                        ReportWhy.NAME to R.string.world_report_name,
                        ReportWhy.DISRUPTION to R.string.world_report_disruption,
                        ReportWhy.OTHER to R.string.world_report_other,
                    ).forEach { (why, words) ->
                        TextButton(onClick = { session.reportInWorld(one.userId, why); chosen = null }) { Text(stringResource(words)) }
                    }
                    if (view.canRemove) {
                        TextButton(onClick = { session.removeFromWorld(one.userId); chosen = null }) {
                            Text(stringResource(R.string.world_remove, one.name), color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { chosen = null }) { Text(stringResource(R.string.close)) } },
        )
    }
}

/** The picture the core draws, the names over the people, and the game's own lines under it. */
@Composable
private fun Picture(session: Session) {
    val context = LocalContext.current
    // The system's "remove animations" makes nobody hop or sway.
    val calm = remember {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
    var shown by remember { mutableStateOf<Drawn?>(null) }
    BoxWithConstraints(Modifier.fillMaxWidth().aspectRatio(16f / 9f)) {
        val density = LocalDensity.current
        // Where the names go, in pixels; the picture itself is drawn in points and scaled up, which a phone draws
        // quickly enough thirty times a second.
        val (w, h) = with(density) { maxWidth.roundToPx() to maxHeight.roundToPx() }
        val (pw, ph) = maxWidth.value.roundToInt() to maxHeight.value.roundToInt()
        LaunchedEffect(pw, ph, calm) {
            // Two bitmaps in turn: the one on screen is never written while it is drawn.
            val bitmaps = arrayOfNulls<Bitmap>(2)
            var turn = 0
            while (isActive) {
                val next = withContext(Dispatchers.Default) {
                    val frame = session.picture(pw, ph, calm) ?: return@withContext null
                    val width = frame.width.toInt()
                    val height = frame.height.toInt()
                    turn = 1 - turn
                    val reuse = bitmaps[turn]?.takeIf { it.width == width && it.height == height }
                    val made = reuse ?: Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                    made.copyPixelsFromBuffer(ByteBuffer.wrap(frame.rgba))
                    bitmaps[turn] = made
                    Drawn(made.asImageBitmap(), frame.labels, frame.lines)
                }
                shown = next
                delay(FRAME_MS)
            }
        }
        val now = shown
        if (now != null) {
            // A picture of moving shapes says nothing to a screen reader; the lines and names below do.
            Image(now.image, contentDescription = null, contentScale = ContentScale.FillBounds, modifier = Modifier.fillMaxSize())
            now.labels.forEach { label ->
                Surface(
                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.7f),
                    shape = MaterialTheme.shapes.small,
                    modifier = Modifier.offset {
                        IntOffset((label.x * w).roundToInt() - 24, (label.y * h).roundToInt() - 20)
                    },
                ) {
                    Text(label.text, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(horizontal = 4.dp))
                }
            }
        }
    }
    shown?.lines?.takeIf { it.isNotEmpty() }?.let { lines ->
        Text(lines.joinToString("\n"), style = MaterialTheme.typography.bodyMedium)
    }
}

/** Four buttons that stay held while pressed: walking, and in the aimed games turning and power. */
@Composable
private fun Pad(session: Session) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
        Way(session, R.string.world_up, 0.0, -1.0)
        Row(horizontalArrangement = Arrangement.spacedBy(56.dp)) {
            Way(session, R.string.world_left, -1.0, 0.0)
            Way(session, R.string.world_right, 1.0, 0.0)
        }
        Way(session, R.string.world_down, 0.0, 1.0)
    }
}

/** One way to go, held while pressed. A screen reader's double tap takes a short step that way. */
@Composable
private fun Way(session: Session, text: Int, x: Double, z: Double) {
    val label = stringResource(text)
    val scope = rememberCoroutineScope()
    Surface(
        color = MaterialTheme.colorScheme.secondaryContainer,
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier
            .size(56.dp)
            .semantics {
                role = Role.Button
                contentDescription = label
                onClick(label) {
                    session.hold(x, z, false, false)
                    scope.launch {
                        delay(STEP_MS)
                        session.hold(0.0, 0.0, false, false)
                    }
                    true
                }
            }
            .pointerInput(x, z) {
                detectTapGestures(onPress = {
                    session.hold(x, z, false, false)
                    tryAwaitRelease()
                    session.hold(0.0, 0.0, false, false)
                })
            },
    ) {
        Box(contentAlignment = Alignment.Center) { Text(label.take(1), style = MaterialTheme.typography.titleMedium) }
    }
}

@Composable
private fun Games(session: Session) {
    Text(stringResource(R.string.games_title), style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
    session.games().forEach { game ->
        Column(Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
            Text(game.title, style = MaterialTheme.typography.bodyLarge)
            Text(game.players(), color = MaterialTheme.colorScheme.onSurfaceVariant)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { session.goToGame(game.id, false) }) { Text(stringResource(R.string.world_play, game.title)) }
                if (game.watchable) {
                    OutlinedButton(onClick = { session.goToGame(game.id, true) }) { Text(stringResource(R.string.world_watch)) }
                }
            }
        }
    }
}

@Composable
private fun GameInfo.players(): String =
    if (minPlayers == maxPlayers) {
        stringResource(R.string.games_players_exactly, minPlayers.toString())
    } else {
        stringResource(R.string.games_players, minPlayers.toString(), maxPlayers.toString())
    }

@Composable
private fun Match(session: Session, match: MatchView, serverId: String) {
    val game = match.game
    Text(game.title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
    if (match.phase == RoundPhase.FINISHED) Text(stringResource(R.string.game_over))
    Text(stringResource(R.string.game_seats, match.players.size.toString(), game.maxPlayers.toString(), game.minPlayers.toString()))
    match.players.firstOrNull { it.host }?.let { Text(stringResource(R.string.game_host, it.name)) }
    val winners = match.players.filter { it.won }.joinToString(", ") { it.name }
    if (winners.isNotEmpty()) Text(stringResource(R.string.game_winner, winners))
    if (match.watching) {
        Text(stringResource(R.string.world_watching))
        match.follows?.let { Text(stringResource(R.string.world_follows, it)) }
    }
    if (match.watchers > 0uL) Text(stringResource(R.string.world_watchers, match.watchers.toString()))
    match.course?.let { Text(stringResource(R.string.game_course, it)) }
    if (match.canChooseCourse) Courses(session, serverId, game)
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (match.canStart) {
            Button(onClick = { session.startRound() }) {
                Text(stringResource(if (match.phase == RoundPhase.FINISHED) R.string.game_again else R.string.game_start))
            }
        }
        if (match.canJoin) Button(onClick = { session.joinMatch() }) { Text(stringResource(R.string.game_join)) }
        if (match.canFollow) OutlinedButton(onClick = { session.followNext() }) { Text(stringResource(R.string.world_follow_next)) }
        OutlinedButton(onClick = { session.leaveGame() }) {
            Text(stringResource(if (match.watching) R.string.world_watch_stop else R.string.game_leave))
        }
    }
    if (!match.watching && match.phase == RoundPhase.PLAYING) Controls(session, match)
}

/** The game courses the community drew (D10-20-02): the host starts the round on one of them. */
@Composable
private fun Courses(session: Session, serverId: String, game: GameInfo) {
    // Mini Golf lists each course with its holes and par; the other games by name, beside their own.
    val named = game.id != "mini-golf"
    var open by rememberSaveable(serverId, game.id) { mutableStateOf(false) }
    var courses by remember(serverId, game.id) { mutableStateOf<List<CourseRow>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var tries by remember { mutableStateOf(0) }
    LaunchedEffect(open, serverId, game.id, tries) {
        courses = null
        if (!open) return@LaunchedEffect
        failed = false
        val read = session.gameCourses(serverId, game.id)
        courses = read
        failed = read == null
    }
    OutlinedButton(onClick = { if (open && failed) tries++ else open = !open }) {
        Text(stringResource(if (failed) R.string.game_courses_failed else R.string.game_course_choose))
    }
    val list = courses
    if (open && list != null) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            TextButton(onClick = { open = false; session.startRoundOn(null) }) { Text(if (named) game.title else stringResource(R.string.game_course_plain)) }
            list.forEach { course ->
                TextButton(onClick = { open = false; session.startRoundOn(course.id) }) {
                    Text(if (named) course.name else stringResource(R.string.game_course_row, course.name, course.holes.toString(), course.pars.toString()))
                }
            }
        }
    }
}

/** The buttons of the game being played: a stick and two buttons, aim and power, or one button. */
@Composable
private fun Controls(session: Session, match: MatchView) {
    when (match.game.control) {
        GameControl.STICK -> {
            Pad(session)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { session.press(GamePress.Main) }) { Text(stringResource(R.string.game_main)) }
                Button(onClick = { session.press(GamePress.Action) }) { Text(stringResource(R.string.game_action)) }
            }
            if (match.atKeypad) {
                Text(stringResource(R.string.game_code, match.digits))
                listOf(0..4, 5..9).forEach { digits ->
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        digits.forEach { d ->
                            OutlinedButton(onClick = { session.press(GamePress.Digit(d.toUByte())) }, modifier = Modifier.widthIn(min = 48.dp)) {
                                Text(d.toString())
                            }
                        }
                    }
                }
            }
        }
        GameControl.AIM -> {
            Pad(session)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { session.press(GamePress.Main) }, enabled = match.canShoot) { Text(stringResource(R.string.game_shoot)) }
                if (match.canPlace) Button(onClick = { session.press(GamePress.Place) }) { Text(stringResource(R.string.game_place)) }
            }
        }
        GameControl.DROP -> Button(onClick = { session.press(GamePress.Main) }, enabled = match.canDrop) {
            Text(stringResource(R.string.game_drop))
        }
    }
}

@Composable
private fun PlayNotice.text(): String = stringResource(
    when (this) {
        PlayNotice.NOT_OPEN -> R.string.world_closed
        PlayNotice.FORBIDDEN -> R.string.world_err_forbidden
        PlayNotice.FULL -> R.string.world_err_full
        PlayNotice.REMOVED -> R.string.world_err_removed
        PlayNotice.REPLACED -> R.string.world_err_replaced
        PlayNotice.LOST -> R.string.world_err_lost
        PlayNotice.FAILED -> R.string.world_err_failed
        PlayNotice.GAME_FULL -> R.string.world_err_game_full
        PlayNotice.GAME_FAILED -> R.string.world_err_game
        PlayNotice.NOBODY_PLAYS -> R.string.world_nobody_plays
        PlayNotice.WATCH_ENDED -> R.string.world_watch_ended
        PlayNotice.TOO_FAR -> R.string.world_too_far
        PlayNotice.REPORTED -> R.string.world_reported
        PlayNotice.REPORT_FAILED -> R.string.world_err_report
    },
)
