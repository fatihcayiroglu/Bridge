#!/usr/bin/env python3
r"""Drive an existing Bridge GPUI client and disposable server under WSLg/Xwayland.

Run as the WSLg desktop user with DISPLAY set, using the distro's /usr/bin/python3
with PyGObject and the Atspi typelib. Also requires D-Bus tools and xdotool.

    /usr/bin/python3 atspi-evidence.py --binary /path/to/bridge-gpui \
      --url http://127.0.0.1:3901 --channel genel --results /path/to/new-result-dir \
      --credentials-stdin < /path/to/disposable-credentials.json

Credentials are JSON keys "username" and "password" with --credentials-stdin,
or environment variables BRIDGE_USER and BRIDGE_PASSWORD. The fixture needs
access to the target text channel and a second channel on the same server.
This driver sends one identifiable test message to the selected disposable channel.
"""

import argparse
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time
from urllib.parse import urlsplit


class Blocked(Exception):
    pass


class Failed(Exception):
    pass


def process_error(exc):
    stderr = getattr(exc, "stderr", None)
    return f"{exc}: {stderr.strip()}" if isinstance(stderr, str) and stderr.strip() else str(exc)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--binary", default=os.getenv("GPUI_BINARY"))
    parser.add_argument("--url", default=os.getenv("BRIDGE_DEV_URL"))
    parser.add_argument("--channel", default=os.getenv("BRIDGE_CHANNEL"))
    parser.add_argument("--server", default=os.getenv("BRIDGE_SERVER"))
    parser.add_argument("--results", type=Path, required=True, help="new evidence directory")
    parser.add_argument("--credentials-stdin", action="store_true")
    parser.add_argument("--wait", type=float, default=20, help="seconds to wait for each observation")
    parser.add_argument("--paging-channel", help="channel the fixture seeded with --paging-count messages 'seed 000'..")
    parser.add_argument("--paging-count", type=int, default=0)
    parser.add_argument("--session", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if not (args.binary and args.url and args.channel):
        parser.error("supply --binary, --url and --channel, or their environment equivalents")
    if not 1 <= args.wait <= 120:
        parser.error("--wait must be between 1 and 120 seconds")
    return args


def disposable_endpoint(url):
    try:
        endpoint = urlsplit(url)
        host = endpoint.hostname
        loopback = ipaddress.ip_address(host).is_loopback if host != "localhost" else True
        if (
            not loopback
            or endpoint.scheme not in ("http", "https")
            or endpoint.username is not None
            or endpoint.password is not None
            or endpoint.path not in ("", "/")
            or endpoint.query
            or endpoint.fragment
            or not endpoint.port
        ):
            raise ValueError()
    except (TypeError, ValueError) as exc:
        raise Blocked("expected a loopback development URL with an explicit port") from exc
    return endpoint


def check_server(endpoint):
    connector = http.client.HTTPSConnection if endpoint.scheme == "https" else http.client.HTTPConnection
    connection = connector(endpoint.hostname, endpoint.port, timeout=3)
    try:
        connection.request("GET", "/api/v1/health/live")
        with connection.getresponse() as response:
            if response.status != 200:
                raise Blocked(f"development server health returned HTTP {response.status}")
    except (OSError, http.client.HTTPException) as exc:
        raise Blocked(f"development server health unavailable: {exc}") from exc
    finally:
        connection.close()


def fixture(from_stdin):
    if from_stdin:
        try:
            credentials = json.loads(sys.stdin.read(16_384))
            username, password = credentials["username"], credentials["password"]
        except (ValueError, KeyError, TypeError) as exc:
            raise Blocked("invalid credentials JSON") from exc
    else:
        username, password = os.getenv("BRIDGE_USER"), os.getenv("BRIDGE_PASSWORD")
    if not all(isinstance(value, str) and value and "\0" not in value for value in (username, password)):
        raise Blocked("disposable username and password are required")
    try:
        username.encode("utf-8")
        password.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise Blocked("fixture credentials must be valid UTF-8") from exc
    return username, password


def command(*args):
    return subprocess.run(args, capture_output=True, text=True, timeout=6, check=True).stdout.strip()


def start_atspi_bus():
    os.environ.pop("AT_SPI_BUS_ADDRESS", None)
    bus = ("gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path", "/org/a11y/bus")
    command(*bus, "--method", "org.a11y.Bus.GetAddress")
    for flag in ("IsEnabled", "ScreenReaderEnabled"):
        command(
            *bus, "--method", "org.freedesktop.DBus.Properties.Set", "org.a11y.Status", flag, "<true>"
        )


def binary_sha256(binary):
    with binary.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def children(node):
    if node is None:
        return
    for index in range(node.get_child_count()):
        child = node.get_child_at_index(index)
        if child is not None:
            yield child


def named_child(node, name):
    return next((child for child in children(node) if child.get_name() == name), None)


class Inspector:
    def __init__(self, atspi, glib, app, wait, evidence):
        self.atspi = atspi
        self.glib = glib
        self.app = app
        self.wait = wait
        self.evidence = evidence
        self.phase = "window"
        self.listener = atspi.EventListener.new(self.event)
        for event in (
            "object:state-changed:focused",
            "object:state-changed:selected",
            "object:text-changed",
            "object:children-changed",
            "object:property-change:accessible-name",
        ):
            self.listener.register(event)

    def event(self, event):
        events = self.evidence["events"]
        if len(events) >= 1_000:
            self.evidence["events_truncated"] = True
            return
        try:
            source = event.source
            if not source or source.get_application().get_process_id() != self.app.pid:
                return
            events.append({
                "phase": self.phase,
                "type": event.type,
                "name": source.get_name(),
                "role": source.get_role_name(),
                "detail": event.detail1,
            })
        except (AttributeError, self.glib.Error):
            return

    def window(self):
        for application in children(self.atspi.get_desktop(0)):
            if application.get_process_id() != self.app.pid:
                continue
            for window in children(application):
                name = window.get_name()
                if name == "Bridge" or name.startswith("Bridge — #"):
                    return window
        return None

    def wait_for(self, phase, observation, predicate):
        self.phase = phase
        deadline = time.monotonic() + self.wait
        context = self.glib.MainContext.default()
        while time.monotonic() < deadline:
            if self.app.poll() is not None:
                raise Failed(f"client exited during {phase} with status {self.app.returncode}")
            for _ in range(50):
                if not context.pending():
                    break
                context.iteration(False)
            try:
                value = predicate()
                if value:
                    return value
            except self.glib.Error as exc:
                self.evidence["last_atspi_error"] = str(exc)
            time.sleep(0.15)
        raise Failed(f"timed out during {phase} waiting for {observation}")

    def selected(self, node):
        return node is not None and node.get_state_set().contains(self.atspi.StateType.SELECTED)

    def click(self, node):
        actions = self.atspi.Action
        for index in range(actions.get_n_actions(node)):
            if actions.get_action_name(node, index).lower() in ("click", "press", "activate"):
                if actions.do_action(node, index):
                    return
                break
        raise Failed(f"AT-SPI activation unavailable for {node.get_name()!r}")

    def snapshot(self, name):
        self.evidence["steps"].append({"step": name, "tree": self.node_dump(self.window())})

    def node_dump(self, node, depth=0):
        if node is None:
            return None
        try:
            state = node.get_state_set()
            result = {
                "name": node.get_name(),
                "role": node.get_role_name(),
                "focused": state.contains(self.atspi.StateType.FOCUSED),
                "selected": state.contains(self.atspi.StateType.SELECTED),
            }
            if result["name"] == "Mesaj":
                text = self.atspi.Text
                result["text"] = text.get_text(node, 0, text.get_character_count(node))
                result["caret"] = text.get_caret_offset(node)
            if depth < 6:
                result["children"] = [self.node_dump(child, depth + 1) for child in children(node)]
            return result
        except self.glib.Error as exc:
            return {"error": str(exc)}

    def group(self, name):
        window = self.window()
        return named_child(window, name) if window else None

    def fixture_item(self, group_name, label):
        def available_item():
            group = self.group(group_name)
            return named_child(group, label) if group else None

        try:
            return self.wait_for("fixture", f"{label} in {group_name}", available_item)
        except Failed as exc:
            if self.app.poll() is not None:
                raise
            raise Blocked(str(exc)) from exc

    def wait_for_channel(self, label):
        def selected_channel():
            window = self.window()
            group = named_child(window, "Kanallar") if window else None
            item = named_child(group, label) if group else None
            return item and self.selected(item) and window.get_name() == f"Bridge — {label}"

        self.wait_for("channel navigation", f"{label} selected and titled", selected_channel)

    def focus_x11(self):
        try:
            windows = command("xdotool", "search", "--onlyvisible", "--pid", str(self.app.pid)).splitlines()
            if len(windows) != 1:
                raise Blocked(f"expected one X11 window for the client, found {len(windows)}")
            window = windows[0]
            # WSLg/Xwayland routes keyboard input to the window the compositor activated.
            # XSetInputFocus alone (windowfocus) does not activate it: proven in
            # prototypes/gpui-client/logs/x11-key-experiment (focus-only: 0 keys, activate: all).
            command("xdotool", "windowactivate", "--sync", window)
            command("xdotool", "windowfocus", "--sync", window)
            focused = command("xdotool", "getwindowfocus")
            if focused != window or command("xdotool", "getwindowpid", focused) != str(self.app.pid):
                raise Failed("X11 focus moved away from the verified GPUI window")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            raise Blocked(f"WSLg X11 focus unavailable: {process_error(exc)}") from exc

    def caret(self):
        node, _ = self.composer_text()
        return None if node is None else self.atspi.Text.get_caret_offset(node)

    def await_keyboard_path(self, expected_end):
        """Prove that injected keys reach the focused composer before sending Return.

        WSLg's Xwayland drops the first XTEST key(s) after `windowactivate --sync` reports the window
        active: the compositor's keyboard enter is asynchronous to the X-level check
        (prototypes/gpui-client/logs/x11-atspi-experiment: a lone Return after activation was lost,
        Enter after earlier input arrived). Probe with Home until AT-SPI observes the caret at 0,
        then End back to the end of the text. Real input only; nothing is synthesised on the app side.
        """
        for attempt in range(1, 21):
            command("xdotool", "key", "--clearmodifiers", "Home")
            deadline = time.monotonic() + 0.6
            while time.monotonic() < deadline:
                if self.caret() == 0:
                    self.evidence["keyboard_probe_attempts"] = attempt
                    command("xdotool", "key", "--clearmodifiers", "End")
                    self.wait_for("keyboard", "caret back at the end after End", lambda: self.caret() == expected_end)
                    return
                time.sleep(0.05)
        raise Blocked("injected keys never reached the focused GPUI window (20 Home probes, caret unchanged)")

    def enter(self, expected_end):
        self.focus_x11()
        try:
            self.await_keyboard_path(expected_end)
            command("xdotool", "key", "--clearmodifiers", "Return")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            raise Blocked(f"WSLg X11 injection unavailable: {process_error(exc)}") from exc

    def composer_text(self):
        node = self.group("Mesaj")
        if node is not None:
            text = self.atspi.Text
            return node, text.get_text(node, 0, text.get_character_count(node))
        return None, None

    def run(self, args, message):
        try:
            self.wait_for("window", "the client PID on the AT-SPI bus", self.window)
        except Failed as exc:
            if self.app.poll() is not None:
                raise
            raise Blocked(str(exc)) from exc
        self.snapshot("app visible on AT-SPI")

        def connected():
            window = self.window()
            return window and named_child(window, "Çevrimiçi")

        self.wait_for("login", "the live Çevrimiçi status", connected)
        self.snapshot("authenticated and online")

        self.focus_x11()
        if args.server:
            item = self.fixture_item("Sunucular", args.server)
            if not self.selected(item):
                self.click(item)
                self.wait_for(
                    "server navigation",
                    f"{args.server} selected",
                    lambda: self.selected(named_child(self.group("Sunucular"), args.server)),
                )

        target = "#" + args.channel.removeprefix("#")
        item = self.fixture_item("Kanallar", target)
        if self.selected(item):
            group = self.group("Kanallar")
            alternative = next((child for child in children(group) if child.get_name() != target), None)
            if alternative is None:
                raise Blocked("navigation requires a second visible text channel")
            alternative_name = alternative.get_name()
            self.click(alternative)
            self.wait_for_channel(alternative_name)
            self.snapshot("navigated to another channel")
            item = named_child(self.group("Kanallar"), target)
            if item is None:
                raise Failed(f"channel disappeared after navigation: {target!r}")
        self.click(item)
        self.wait_for_channel(target)
        self.snapshot("navigated to target channel")

        composer = self.group("Mesaj")
        if composer is None:
            raise Failed("accessible composer not found")
        if not self.atspi.Component.grab_focus(composer):
            raise Failed("AT-SPI could not focus the composer")
        if not self.atspi.EditableText.set_text_contents(composer, message):
            raise Failed("AT-SPI could not set the composer text")

        def composed():
            node, text = self.composer_text()
            return (
                node
                and node.get_state_set().contains(self.atspi.StateType.FOCUSED)
                and text == message
            )

        self.wait_for("composer", "focused composer with exact Turkish and emoji text", composed)
        self.snapshot("composer text round-tripped")
        self.enter(self.atspi.Text.get_character_count(self.group("Mesaj")))

        def delivered():
            messages = self.group("Mesajlar")
            if messages and self.composer_text()[1] == "":
                return any(child.get_name().endswith(": " + message) for child in children(messages))
            return False

        self.wait_for("delivery", "the exact message without pending or failed status", delivered)
        self.snapshot("sent message visible in accessible timeline")
        self.keyboard_navigation(target)
        if args.paging_channel:
            self.paging(args.paging_channel, args.paging_count)
        else:
            self.evidence["paging"] = "NOT_RUN: fixture provided no seeded channel (--paging-channel)"

    # ── keyboard navigation (real XTEST keys, observed through AT-SPI) ──────────
    def key(self, *names):
        for name in names:
            command("xdotool", "key", "--clearmodifiers", name)

    def focused_name(self):
        def walk(node, depth=0):
            if node is None or depth > 6:
                return None
            if node.get_state_set().contains(self.atspi.StateType.FOCUSED):
                return node.get_name()
            for child in children(node):
                found = walk(child, depth + 1)
                if found:
                    return found
            return None
        return walk(self.window())

    def expect_focus(self, step, name):
        self.wait_for("keyboard", f"{step}: focus on {name!r}", lambda: self.focused_name() == name)
        self.evidence.setdefault("keyboard_steps", []).append({"step": step, "focused": name})

    def expect_channel(self, step, label):
        self.wait_for_channel(label)
        self.evidence.setdefault("keyboard_steps", []).append({"step": step, "channel": label})

    def keyboard_navigation(self, target):
        names = [child.get_name() for child in children(self.group("Kanallar"))]
        if target not in names or len(names) < 2:
            raise Blocked(f"keyboard navigation needs the target and another text channel, got {names}")
        index = names.index(target)
        nxt = names[(index + 1) % len(names)]
        self.focus_x11()
        self.expect_focus("start", "Mesaj")
        self.key("Tab")
        self.expect_focus("Tab: composer -> channel list (selected item focused)", target)
        self.key("Down")
        self.expect_channel("Down in channel list", nxt)
        self.expect_focus("focus follows the selection", nxt)
        self.key("Up")
        self.expect_channel("Up in channel list", target)
        self.key("Return")
        self.expect_focus("Enter in channel list -> composer", "Mesaj")
        self.key("alt+Down")
        self.expect_channel("Alt+Down from the composer", nxt)
        self.key("alt+Up")
        self.expect_channel("Alt+Up from the composer", target)
        self.key("Tab", "Tab")
        self.expect_focus("Tab, Tab -> message list", "Mesajlar")
        self.key("Escape")
        self.expect_focus("Escape -> composer", "Mesaj")
        self.snapshot("keyboard navigation complete")

    # ── history paging through prevCursor in the real window ─────────────────────
    def paging(self, channel, count):
        label = "#" + channel.removeprefix("#")
        self.click(self.fixture_item("Kanallar", label))
        self.wait_for_channel(label)

        def rows():
            return [child.get_name() for child in children(self.group("Mesajlar"))]

        first = self.wait_for("paging", "the newest page", lambda: rows() if len(rows()) > 0 else None)
        self.evidence["paging_initial_rows"] = len(first)
        if len(first) >= count:
            raise Blocked(f"seeded {count} messages fit in one page ({len(first)}); nothing to page")
        self.focus_x11()
        self.key("Tab", "Tab")  # composer -> channel list -> message list
        self.expect_focus("Tab, Tab -> message list", "Mesajlar")
        oldest = f"seed {0:03d}"
        deadline = time.monotonic() + self.wait
        presses = 0
        while time.monotonic() < deadline:
            self.key("Home")  # scroll to the top; the client requests the prevCursor page
            presses += 1
            try:
                self.wait_for("paging", "an older page", lambda: len(rows()) > self.evidence.get("paging_rows", len(first)))
            except Failed:
                pass
            current = rows()
            self.evidence["paging_rows"] = len(current)
            if any(name.endswith(": " + oldest) for name in current):
                self.evidence["paging"] = {"pages_requested_by_home": presses, "rows": len(current), "seeded": count}
                if len(current) < count:
                    raise Failed(f"oldest seed visible but only {len(current)} of {count} rows")
                self.snapshot("older history loaded through prevCursor")
                return
        raise Failed(f"oldest seed message never appeared after {presses} Home presses ({len(rows())} rows)")


def redact(value, secret):
    if isinstance(value, str):
        return value.replace(secret, "[redacted]")
    if isinstance(value, dict):
        return {key: redact(item, secret) for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item, secret) for item in value]
    return value


def main():
    args = parse_args()
    if not args.session:
        if not shutil.which("dbus-run-session"):
            print("BLOCKED: dbus-run-session is required", file=sys.stderr)
            return 2
        os.execvp("dbus-run-session", ["dbus-run-session", "--", sys.executable, __file__, *sys.argv[1:], "--session"])
    os.umask(0o077)
    try:
        args.results.mkdir(mode=0o700, parents=True, exist_ok=False)
    except OSError as exc:
        print(f"BLOCKED: cannot create a new evidence directory: {exc}", file=sys.stderr)
        return 2

    evidence = {"classification": "BLOCKED", "backend": "WSLg Xwayland", "steps": [], "events": []}
    app = inspector = None
    password = None
    result = 2
    try:
        username, password = fixture(args.credentials_stdin)
        endpoint = disposable_endpoint(args.url)
        evidence["endpoint"] = f"{endpoint.scheme}://{endpoint.netloc}"
        binary = Path(args.binary).resolve()
        if not binary.is_file() or not os.access(binary, os.X_OK):
            raise Blocked("client binary is missing or not executable")
        if not os.getenv("DISPLAY") or not all(shutil.which(tool) for tool in ("gdbus", "xdotool")):
            raise Blocked("the WSLg X11 display, gdbus and xdotool are required")
        check_server(endpoint)
        evidence["binary_sha256"] = binary_sha256(binary)
        try:
            import gi

            gi.require_version("Atspi", "2.0")
            from gi.repository import Atspi, GLib

            start_atspi_bus()
            if Atspi.init() not in (0, 1):
                raise Blocked("could not initialize AT-SPI")
        except (ImportError, ValueError, subprocess.SubprocessError) as exc:
            raise Blocked(f"private AT-SPI session unavailable: {process_error(exc)}") from exc

        env = os.environ.copy()
        for key in (
            "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "GPUI_DISABLE_ACCESSKIT", "BRIDGE_TEXT_LOG",
            "BRIDGE_EXIT_AFTER", "BRIDGE_DUMP", "RUST_LOG",
        ):
            env.pop(key, None)
        env.update(BRIDGE_URL=args.url, BRIDGE_USER=username, BRIDGE_PASSWORD=password, BRIDGE_KEY_LOG="1")
        message = f"GPUI AT-SPI {secrets.token_hex(6)} · ışğüöç İŞĞÜÖÇ · 👩‍🔬 🇹🇷"
        evidence["message"] = message
        with (args.results / "app.log").open("wb") as log:
            app = subprocess.Popen([str(binary)], env=env, stdout=log, stderr=subprocess.STDOUT)
        inspector = Inspector(Atspi, GLib, app, args.wait, evidence)
        inspector.run(args, message)
        evidence["classification"] = "PASS"
        result = 0
    except Blocked as exc:
        evidence["error"] = str(exc)
    except Exception as exc:
        evidence["classification"] = "FAIL"
        evidence["error"] = f"{type(exc).__name__}: {exc}"
        result = 1
    finally:
        if inspector is not None and result != 0:
            try:
                inspector.snapshot("last observed tree")
            except Exception as exc:
                evidence["snapshot_error"] = str(exc)
        if app is not None:
            evidence["app_exit_before_cleanup"] = app.poll()
            if app.poll() is None:
                app.terminate()
                try:
                    app.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    app.kill()
                    app.wait()
            evidence["app_exit_after_cleanup"] = app.returncode

        classification = evidence["classification"]
        if password:
            app_log = args.results / "app.log"
            if app_log.exists():
                log = app_log.read_bytes()
                redacted = log.replace(password.encode(), b"[redacted]")
                if redacted != log:
                    app_log.write_bytes(redacted)
            evidence = redact(evidence, password)
            evidence["classification"] = classification
        content = json.dumps(evidence, ensure_ascii=False, indent=2)
        (args.results / "atspi-evidence.json").write_text(content + "\n", encoding="utf-8")
    print(f"{evidence['classification']}: {args.results / 'atspi-evidence.json'}")
    return result


if __name__ == "__main__":
    sys.exit(main())
