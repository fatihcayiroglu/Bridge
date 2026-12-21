#!/usr/bin/env python3
"""AT-SPI verification for the GPUI AccessKit spike (what Orca would see).

Finds the a11y-demo application on the AT-SPI bus, dumps its accessible tree (roles, names,
states, text), then exercises the action path the way a screen reader / AT tool would:
  1. grabFocus() on the composer          -> AccessKit Action::Focus
  2. EditableText.setTextContents(...)    -> AccessKit Action::SetValue
  3. Action.doAction(0) on the button     -> AccessKit Action::Click (message sent)
and dumps the tree again after each step. Also records AT-SPI events (focus, text, children).

usage: atspi_dump.py OUT_DIR [app-name-substring]
"""
import json
import os
import sys
import threading
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib  # noqa: E402

OUT = sys.argv[1] if len(sys.argv) > 1 else "."
NEEDLE = sys.argv[2] if len(sys.argv) > 2 else "Bridge"
events = []


def states(acc):
    ss = acc.get_state_set()
    return sorted(Atspi.StateType(s).value_nick for s in ss.get_states())


def node(acc, depth=0, max_depth=8):
    d = {"role": acc.get_role_name(), "name": acc.get_name(), "states": states(acc)}
    try:
        d["description"] = acc.get_description()
    except Exception:
        pass
    try:
        text = acc.get_text_iface()
        if text is not None:
            n = Atspi.Text.get_character_count(acc)
            d["text"] = Atspi.Text.get_text(acc, 0, n)
            d["caret"] = Atspi.Text.get_caret_offset(acc)
            sel = Atspi.Text.get_n_selections(acc)
            if sel:
                r = Atspi.Text.get_selection(acc, 0)
                d["selection"] = [r.start_offset, r.end_offset]
    except Exception as e:  # noqa: BLE001
        d["text_error"] = str(e)
    try:
        comp = acc.get_component_iface()
        if comp is not None:
            e = Atspi.Component.get_extents(acc, Atspi.CoordType.WINDOW)
            d["extents_window"] = [e.x, e.y, e.width, e.height]
    except Exception:
        pass
    try:
        act = acc.get_action_iface()
        if act is not None:
            d["actions"] = [Atspi.Action.get_action_name(acc, i) for i in range(Atspi.Action.get_n_actions(acc))]
    except Exception:
        pass
    if depth < max_depth:
        d["children"] = [node(acc.get_child_at_index(i), depth + 1, max_depth) for i in range(acc.get_child_count())]
    return d


def find_app():
    desktop = Atspi.get_desktop(0)
    names = []
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        names.append(app.get_name())
        for j in range(app.get_child_count()):
            w = app.get_child_at_index(j)
            if w is not None and NEEDLE in (w.get_name() or ""):
                return app, names
        if NEEDLE.lower() in (app.get_name() or "").lower():
            return app, names
    return None, names


def find(acc, role):
    if acc.get_role_name() == role:
        return acc
    for i in range(acc.get_child_count()):
        r = find(acc.get_child_at_index(i), role)
        if r is not None:
            return r
    return None


def on_event(ev):
    try:
        src = ev.source
        events.append({"t": round(time.time(), 3), "type": ev.type, "source_role": src.get_role_name() if src else None,
                       "source_name": src.get_name() if src else None, "detail1": ev.detail1, "any": str(ev.any_data)[:120]})
    except Exception as e:  # noqa: BLE001
        events.append({"type": ev.type, "error": str(e)})


def main():
    result = {"steps": []}
    listener = Atspi.EventListener.new(on_event)
    for t in ("object:state-changed:focused", "object:text-changed", "object:children-changed",
              "object:text-caret-moved", "object:property-change:accessible-name"):
        listener.register(t)

    app = None
    for _ in range(40):
        app, names = find_app()
        if app is not None:
            break
        time.sleep(0.25)
    result["apps_on_bus"] = names
    if app is None:
        result["error"] = "application not found on the AT-SPI bus"
        return result
    result["app"] = {"name": app.get_name(), "toolkit": app.get_toolkit_name() if hasattr(app, "get_toolkit_name") else None}

    def step(name):
        time.sleep(0.8)
        pump(0.5)
        result["steps"].append({"step": name, "tree": node(app)})

    step("initial")
    composer = find(app, "entry") or find(app, "text")
    button = find(app, "push button") or find(app, "button")
    result["found"] = {"composer": composer is not None, "button": button is not None}
    if composer is not None:
        Atspi.Component.grab_focus(composer)
        step("after grab_focus(composer)")
        try:
            Atspi.EditableText.set_text_contents(composer, "Orca'dan merhaba: ığüşöç İĞÜŞÖÇ 👍")
        except Exception as e:  # noqa: BLE001
            result["set_text_error"] = str(e)
        step("after setTextContents")
    if button is not None:
        try:
            Atspi.Action.do_action(button, 0)
        except Exception as e:  # noqa: BLE001
            result["do_action_error"] = str(e)
        step("after doAction(button)")
    pump(1.0)
    result["events"] = events
    return result


def pump(seconds):
    ctx = GLib.MainContext.default()
    end = time.time() + seconds
    while time.time() < end:
        ctx.iteration(False)
        time.sleep(0.01)


if __name__ == "__main__":
    r = main()
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "atspi-dump.json"), "w", encoding="utf-8") as f:
        json.dump(r, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: r.get(k) for k in ("apps_on_bus", "app", "found", "error")}, ensure_ascii=False))
