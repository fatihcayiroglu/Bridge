#!/usr/bin/env python3
r"""Orca + AT-SPI run against a Bridge GPUI window under WSLg (workstream G4, 2026-12-10).

Starts a private D-Bus session with the AT-SPI bus marked "screen reader enabled", starts the real Orca screen reader
with its debug log, launches the given GPUI binary, and then over AT-SPI:
  * finds the composer and gives it focus (Orca announces the focused editable text);
  * reads the composer through the EditableText/Text interfaces, writing a fixed probe string;
  * waits while the binary receives incoming messages (the a11y_fixture example sends them), so Orca gets the live
    announcements.
Orca's debug file records the speech it generated ("SPEECH OUTPUT"). Those lines are extracted to orca-speech.txt.
That is Orca evidence: what Orca decided to speak. Whether audio reached a speaker under WSLg is not claimed.

    dbus-run-session not needed by the caller; the script re-executes itself under it.
    /usr/bin/python3 orca-atspi-run.py --binary target/debug/examples/a11y_fixture --results DIR [--fixture]

Run as the WSLg desktop user with DISPLAY set. The only text this script types is PROBE_TEXT. With --fixture,
the window's content is fixture data (not user data).
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

PROBE_TEXT = "orca probe ışğ 1"
FIXTURE_ANNOUNCEMENTS = (
    "Ece yeni mesaj gönderdi: Yeni fixture mesajı 0",
    "Leyla yeni mesaj gönderdi: رسالة جديدة 1",
    "Ali yeni mesaj gönderdi: New fixture message 2",
)


def speech_checks(speech, fixture):
    utterances = []
    for line in speech:
        output = line.partition("SPEECH OUTPUT: '")[2]
        utterance = output.rpartition("' {")[0].rstrip("\u200b")
        if utterance:
            utterances.append(utterance)
    yield (
        "orca_spoke_composer",
        any(utterance.split()[:2] == ["Mesaj", "entry"] for utterance in utterances),
        "Orca speech names the focused entry 'Mesaj'",
    )
    if fixture:
        counts = [utterances.count(expected) for expected in FIXTURE_ANNOUNCEMENTS]
        yield "orca_spoke_announcements", all(count == 1 for count in counts), f"fixture arrival speech counts={counts}"


def sh(*cmd, check=True):
    return subprocess.run(cmd, check=check, capture_output=True, text=True)


def start_atspi_bus():
    os.environ.pop("AT_SPI_BUS_ADDRESS", None)
    bus = ("gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path", "/org/a11y/bus")
    sh(*bus, "--method", "org.a11y.Bus.GetAddress")
    for flag in ("IsEnabled", "ScreenReaderEnabled"):
        sh(*bus, "--method", "org.freedesktop.DBus.Properties.Set", "org.a11y.Status", flag, "<true>")


def walk(node, depth=0, out=None, max_depth=12):
    out = [] if out is None else out
    if node is None or depth > max_depth:
        return out
    try:
        out.append({"depth": depth, "role": node.get_role_name(), "name": node.get_name()})
        for i in range(node.get_child_count()):
            walk(node.get_child_at_index(i), depth + 1, out, max_depth)
    except Exception as exc:  # a node can vanish while walking
        out.append({"depth": depth, "error": type(exc).__name__})
    return out


def find(node, pred, depth=0):
    if node is None or depth > 12:
        return None
    try:
        if pred(node):
            return node
        for i in range(node.get_child_count()):
            hit = find(node.get_child_at_index(i), pred, depth + 1)
            if hit is not None:
                return hit
    except Exception:
        return None
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", required=True)
    ap.add_argument("--results", type=Path, required=True)
    ap.add_argument("--fixture", action="store_true", help="binary is the a11y_fixture example")
    ap.add_argument("--orca-wayland", action="store_true", help="run Orca on WSLg's Wayland socket")
    ap.add_argument("--listen", type=float, default=22.0, help="seconds to keep Orca listening for announcements")
    ap.add_argument("--session", action="store_true", help=argparse.SUPPRESS)
    a = ap.parse_args()
    if not a.session:
        os.execvp("dbus-run-session", ["dbus-run-session", "--", sys.executable, __file__, *sys.argv[1:], "--session"])

    a.results.mkdir(parents=True, exist_ok=False)
    ev = {"backend": "WSLg (X11 via Xwayland)", "checks": {}, "notes": []}
    rc = 1
    orca = app = None

    def check(name, ok, detail=""):
        ev["checks"][name] = {"ok": bool(ok), "detail": str(detail)}
        print(f"CHECK {name} {'PASS' if ok else 'FAIL'} {detail}", flush=True)

    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi

        start_atspi_bus()
        # Orca reads this GSettings key; without dconf in this private session the memory backend applies.
        sh("gsettings", "set", "org.gnome.desktop.a11y.applications", "screen-reader-enabled", "true", check=False)
        Atspi.init()
        orca_debug = a.results / "orca-debug.log"
        orca_bin = shutil.which("orca")
        check("orca_installed", orca_bin is not None, orca_bin)
        version = sh("orca", "--version", check=False).stdout.strip() if orca_bin else ""
        ev["orca_version"] = version
        env = os.environ.copy()
        env.pop("WAYLAND_DISPLAY", None)
        env["BRIDGE_LOCALE"] = "tr"
        with (a.results / "orca.stdout.log").open("wb") as olog:
            # Orca 46.1 under WSLg Xwayland dies with X BadWindow (XInputExtension); --orca-wayland runs Orca on the
            # WSLg Wayland socket instead (the app stays on X11; AT-SPI is display-independent).
            orca_env = env.copy()
            if a.orca_wayland:
                orca_env.update(WAYLAND_DISPLAY="wayland-0", GDK_BACKEND="wayland")
            ev["orca_display"] = "wayland-0" if a.orca_wayland else "x11 :0"
            orca = subprocess.Popen(["orca", "--replace", f"--debug-file={orca_debug}"], env=orca_env, stdout=olog, stderr=subprocess.STDOUT)
        time.sleep(6)
        check("orca_running", orca.poll() is None, f"pid={orca.pid} exit={orca.poll()}")

        cmd = [a.binary]
        if a.fixture:
            cmd += ["--log", str(a.results / "fixture.log"), "--arrivals", "3", "--arrival-every", "5", "--exit-after", "90"]
        with (a.results / "app.log").open("wb") as alog:
            app = subprocess.Popen(cmd, env=env, stdout=alog, stderr=subprocess.STDOUT)

        desktop = Atspi.get_desktop(0)
        win_app = None
        deadline = time.time() + 30
        while time.time() < deadline and win_app is None:
            for i in range(desktop.get_child_count()):
                c = desktop.get_child_at_index(i)
                try:
                    if c is not None and c.get_process_id() == app.pid:
                        win_app = c
                except Exception:
                    pass
            time.sleep(0.5)
        check("app_on_atspi_bus", win_app is not None, f"pid={app.pid}")
        if win_app is None:
            raise RuntimeError("application not on the AT-SPI bus")

        composer = None
        deadline = time.time() + 20
        while time.time() < deadline and composer is None:
            composer = find(win_app, lambda n: n.get_name() == "Mesaj" and n.get_role_name() in ("text", "entry", "editbar"))
            time.sleep(0.5)
        check("composer_found", composer is not None, composer.get_role_name() if composer else "")
        (a.results / "tree-initial.json").write_text(json.dumps(walk(win_app), ensure_ascii=False, indent=1), "utf-8")

        if composer is not None:
            comp = composer.get_component_iface()
            check("composer_grab_focus", comp is not None and comp.grab_focus(), "Component.grab_focus")
            time.sleep(2)
            et = composer.get_editable_text_iface()
            if et is not None:
                et.set_text_contents(PROBE_TEXT)
                time.sleep(1.5)
            value = Atspi.Text.get_text(composer, 0, -1) if composer.get_text_iface() is not None else None
            check("composer_text_roundtrip", value == PROBE_TEXT, f"len={len(value or '')}")

        if a.fixture:
            time.sleep(a.listen)

        (a.results / "tree-final.json").write_text(json.dumps(walk(win_app), ensure_ascii=False, indent=1), "utf-8")
    except Exception as exc:
        ev["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        if app is not None and app.poll() is None:
            app.terminate()
            try:
                app.wait(timeout=5)
            except subprocess.TimeoutExpired:
                app.kill()
        time.sleep(1)
        if orca is not None and orca.poll() is None:
            orca.terminate()
            try:
                orca.wait(timeout=5)
            except subprocess.TimeoutExpired:
                orca.kill()

    # What Orca generated for speech.
    speech = []
    dbg = a.results / "orca-debug.log"
    if dbg.exists():
        for line in dbg.read_text("utf-8", errors="replace").splitlines():
            if "SPEECH OUTPUT: " in line:
                speech.append(line.strip())
    (a.results / "orca-speech.txt").write_text("\n".join(speech) + "\n", "utf-8")
    for result in speech_checks(speech, a.fixture):
        check(*result)
    ev["speech_lines"] = len(speech)
    failed = [k for k, v in ev["checks"].items() if not v["ok"]]
    ev["classification"] = "PASS" if not failed and "error" not in ev else "FAIL"
    rc = 0 if ev["classification"] == "PASS" else 1
    (a.results / "evidence.json").write_text(json.dumps(ev, ensure_ascii=False, indent=1), "utf-8")
    print(f"ORCA_RUN_EXIT={rc} failed={failed} error={ev.get('error')}", flush=True)
    return rc


if __name__ == "__main__":
    sys.exit(main())
