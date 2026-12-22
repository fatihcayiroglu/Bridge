gpui-a11y — Spike 2: screen-reader accessibility for GPUI via AccessKit (AT-SPI)
===============================================================================
Binary: a11y-demo — GPUI 0.2.2 with the Bridge "accesskit" patch (vendor/gpui/src/accessibility.rs:
per-window accesskit_unix adapter, focus/bounds hooks, Window::set_accessibility_tree /
on_accessibility_action). The demo exposes a #genel channel: heading, message list (polite live
region), multi-line composer (text runs, caret/selection), "Gönder" button.

run.sh (as root; GUI and AT-SPI client run as the desktop user):
 1. enables toolkit accessibility (gsettings + org.a11y.Status.IsEnabled)
 2. for GPUI's Wayland and X11 backends: starts the demo and runs atspi_dump.py (libatspi via
    PyGObject) which dumps roles/names/states/text/extents, then performs grabFocus,
    EditableText.setTextContents (Turkish + emoji) and Action.doAction(click) and dumps again,
    recording AT-SPI events (text-changed, caret-moved, children-changed).
 3. KIT_INTERACTIVE=1 only: Orca listening test (ORCA-SCRIPT.txt), 5 minutes.

Results: $KIT_RESULTS/spikes/gpui-a11y/{wayland,x11}/atspi-dump.json, a11y-app.log (action log),
  run.log, system-info.txt, ORCA-SCRIPT.txt (+ ORCA-NOTES.txt written by the tester).
Accerciser (packages.txt) can be used to browse the same tree interactively.
