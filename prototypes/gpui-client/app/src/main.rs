//! bridge-gpui — GPUI development client against a real Bridge server.
//!
//!   bridge-gpui --url http://127.0.0.1:3901 --user NAME --password PASS [--exit-after SECS] [--dump FILE]
//!               [--data-dir DIR]
//! Drafts are kept encrypted in DIR/drafts.sqlite (default: the platform data directory) with the
//! account key in the OS credential store; without a usable keystore the session keeps no drafts.
//! Env fallbacks: BRIDGE_URL, BRIDGE_USER, BRIDGE_PASSWORD (a password field with masking is a
//! known gap of the prototype, so credentials come from the command line or environment).

// A release opens no console window on Windows; a development build keeps its output.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::{cell::RefCell, path::Path, process::ExitCode, rc::Rc, time::Duration};

use bridge_gpui_client::{
    alerts::Alert, backend, desktop, spawn_event_pump, state::Command, ui, updates, video,
};
use bridge_shell::global_hotkeys;
use bridge_shell::shortcuts::Platform;
use bridge_shell::single_instance::{self, Instance};
use gpui::{App, Application, TitlebarOptions, WindowOptions, prelude::*};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let arg = |n: &str, env: &str| {
        args.iter()
            .position(|a| a == n)
            .and_then(|i| args.get(i + 1))
            .cloned()
            .or_else(|| std::env::var(env).ok())
    };
    // A `bridge://` link in this launch: routed below if we become the primary, otherwise it
    // is the ONLY argument forwarded to the running instance (login flags and profile data
    // stay in the process that received them, never on the single-instance socket).
    let initial_link =
        bridge_shell::deeplink::from_argv(&args).and_then(bridge_shell::deeplink::parse);
    let forwarded: Vec<String> = initial_link
        .iter()
        .map(bridge_shell::deeplink::DeepLink::to_url)
        .collect();
    let profile = arg("--data-dir", "BRIDGE_DATA_DIR").map(std::path::PathBuf::from);
    let primary = match acquire_instance(profile.as_deref(), &forwarded) {
        Ok(Instance::Primary(primary)) => Rc::new(primary),
        Ok(Instance::Secondary { delivered: true }) => return ExitCode::SUCCESS,
        Ok(Instance::Secondary { delivered: false }) => {
            eprintln!("The running Bridge window could not be reached.");
            return ExitCode::FAILURE;
        }
        Err(error) => {
            eprintln!("Could not acquire the Bridge desktop instance: {error}");
            return ExitCode::FAILURE;
        }
    };
    let activation = primary.clone();
    let creds = backend::Credentials {
        base_url: arg("--url", "BRIDGE_URL").unwrap_or_else(|| "http://127.0.0.1:3901".into()),
        username: arg("--user", "BRIDGE_USER").unwrap_or_default(),
        password: arg("--password", "BRIDGE_PASSWORD").unwrap_or_default(),
    };
    let exit_after: Option<u64> =
        arg("--exit-after", "BRIDGE_EXIT_AFTER").and_then(|s| s.parse().ok());
    // The way out when the look keeps the window from being used at all.
    let safe_look = std::env::args().any(|a| a == "--safe-appearance");
    let dump = arg("--dump", "BRIDGE_DUMP");
    let data_dir = profile.or_else(default_data_dir);
    if let Some(dir) = &data_dir {
        bridge_gpui_client::kept::Fault::watch(dir.clone());
    }
    // Remembered main-window placement (`window-state.json` in the profile/data directory).
    let desktop = desktop::Desktop::load(data_dir.as_deref());
    // Opt-in system-wide hotkeys (`global-hotkeys.json`); off unless the user enables them.
    let hotkey_plan = match &data_dir {
        Some(dir) => global_hotkeys::plan_from_file(
            &dir.join(global_hotkeys::FILE_NAME),
            Platform::current(),
        ),
        None => Err(global_hotkeys::StartError::Unsupported),
    };
    let base_url = creds.base_url.clone();
    let sealed_home = data_dir
        .clone()
        .map(bridge_gpui_client::sealed::courier::Home::on_this_computer);
    let (video_tiles, video_wake) = video::VideoTiles::new();
    let (link, runtime) = backend::start_network_with(creds, video_tiles.clone(), sealed_home)
        .expect("network runtime");
    let backend::BackendLink { commands, events } = link;
    let talk_control = runtime.talk_control();

    Application::new()
        .with_assets(bridge_gpui_client::icons::Assets)
        .run(move |cx: &mut App| {
            ui::bind_keys(cx);
            // Key-delivery diagnostic: compiled only with `--features key-log`, then opt-in with
            // BRIDGE_KEY_LOG=1; logs key names/actions/targets, never typed content (src/keylog.rs).
            #[cfg(feature = "key-log")]
            bridge_gpui_client::keylog::install(cx);
            let desktop = Rc::new(RefCell::new(desktop));
            let placement = desktop.borrow().placement(cx);
            let display_id = desktop::display_for(cx, &placement);
            let cmd = commands.clone();
            let window = cx
                .open_window(
                    WindowOptions {
                        window_bounds: Some(desktop::window_bounds_for(&placement)),
                        display_id,
                        titlebar: Some(TitlebarOptions {
                            title: Some("Bridge (GPUI geliştirme istemcisi)".into()),
                            ..Default::default()
                        }),
                        app_id: Some("bridge-gpui-client".into()),
                        #[cfg(feature = "shots")]
                        show: !ui::shots::wanted(),
                        #[cfg(feature = "shots")]
                        focus: !ui::shots::wanted(),
                        ..Default::default()
                    },
                    move |window, cx| {
                        let video_grid =
                            cx.new(|cx| video::VideoGrid::new(video_tiles, video_wake, cx));
                        cx.new(|cx| {
                            let mut view = ui::ClientView::new(cmd, window, cx);
                            view.state.address = base_url.clone();
                            view.set_talk_control(talk_control);
                            view.set_video_grid(video_grid, cx);
                            match data_dir {
                                Some(dir) => {
                                    view.set_avatar_file(dir.join("avatar.json"));
                                    view.set_controls_file(dir.join("controls.json"));
                                    view.state.keep_alerts_in(dir.join("notices.json"));
                                    view.state.keep_cues_in(dir.join("cues.json"));
                                    view.state.keep_parts_in(dir.join("parts.json"));
                                    let sound = view.state.keep_sound_in(dir.join("sound.json"));
                                    view.dispatch(sound, cx);
                                    view.state.keep_layout_in(dir.join("layout.json"));
                                    view.keep_language_in(dir.join("language.json"));
                                    view.keep_looks_in(&dir, cx);
                                    if safe_look {
                                        view.safe_look(cx);
                                    }
                                    view.keep_drafts_in(dir);
                                    // Durable encrypted channel sends (G8): queue
                                    // before dispatch, replay after restart with the
                                    // same ackIds, scoped to this backend.
                                    view.enable_channel_outbox(&base_url, cx);
                                }
                                None => {
                                    eprintln!(
                                        "no data directory; this session keeps no durable drafts"
                                    )
                                }
                            }
                            view
                        })
                    },
                )
                .unwrap();
            let view = window
                .update(cx, |_, _, cx| cx.entity().downgrade())
                .unwrap();
            spawn_event_pump(view.clone(), events, cx);
            // A link this launch was started with (cold start): route it now; the reducer fetches
            // whatever is not loaded yet and finishes when the listings arrive.
            if let Some(link) = initial_link.as_ref() {
                let _ = window.update(cx, |view, _, cx| {
                    let cmds = view.state.offer_deep_link(link);
                    view.dispatch(cmds, cx);
                });
            }
            // Register only after the window exists: a refused registration must never take the app
            // down, it just leaves the in-window shortcuts in charge.
            let hotkeys = Rc::new(RefCell::new(match &hotkey_plan {
                Ok(plan) => match global_hotkeys::ActiveHotkeys::start(plan) {
                    Ok(active) => Some(active),
                    Err(error) => {
                        eprintln!("global hotkeys unavailable: {error:?}");
                        None
                    }
                },
                Err(error) => {
                    if !matches!(
                        error,
                        global_hotkeys::StartError::Plan(global_hotkeys::PlanError::Disabled)
                    ) {
                        eprintln!("global hotkeys not configured: {error:?}");
                    }
                    None
                }
            }));
            let tray = Rc::new(RefCell::new(desktop::DesktopTray::start()));
            let close_tray = tray.clone();
            let close_desktop = desktop.clone();
            let close_view = view.clone();
            window
                .update(cx, move |_, window, cx| {
                    window.on_window_should_close(cx, move |window, cx| {
                        save_placement(&close_desktop, window, cx);
                        if close_tray.borrow_mut().hide(window) {
                            let _ = close_view.update(cx, |view, cx| {
                                // The window can no longer see a held push-to-talk key: release it before
                                // going to the tray, then mark the conversation view hidden.
                                let release = view.state.release_talk();
                                view.dispatch(release, cx);
                                view.rest_videos(cx);
                                let commands = view.state.set_hidden_in_tray(true);
                                view.dispatch(commands, cx);
                            });
                            return false;
                        }
                        cx.defer(|cx| cx.quit());
                        true
                    });
                })
                .unwrap();
            let installed = Rc::new(updates::Installed::this());
            let releases = match updates::watch() {
                Ok(releases) => Some(releases),
                Err(why) => {
                    eprintln!("no automatic updates: {why}");
                    None
                }
            };
            let notifier = bridge_shell::notify::Notifier::start();
            let loop_installed = installed.clone();
            let loop_desktop = desktop.clone();
            let loop_tray = tray.clone();
            let loop_hotkeys = hotkeys.clone();
            cx.spawn(async move |cx| {
                let opened = std::time::Instant::now();
                let mut unproven = true;
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(250))
                        .await;
                    if unproven && opened.elapsed() >= updates::HEALTHY_AFTER {
                        unproven = false;
                        if let Some(installed) = loop_installed.as_ref() {
                            installed.works();
                        }
                    }
                    let mut activate = false;
                    let mut links = Vec::new();
                    for launch in activation.incoming.try_iter().take(32) {
                        // Any forwarded launch means "show the window"; a forwarded link also routes.
                        activate = true;
                        for arg in &launch.args {
                            if let Some(link) = bridge_shell::deeplink::parse(arg) {
                                links.push(link);
                            }
                        }
                    }
                    let clicked = notifier.clicked();
                    activate |= !clicked.is_empty();
                    let updated = window.update(cx, |view, window, cx| {
                        if let Some(version) = releases.as_ref().and_then(|r| r.try_iter().last()) {
                            view.state.update_ready = Some(version);
                            cx.notify();
                        }
                        if let Some(active) = loop_hotkeys.borrow_mut().as_mut() {
                            for event in active.poll() {
                                let commands = view.state.apply_global_hotkey(event);
                                view.dispatch(commands, cx);
                            }
                        }
                        if !loop_tray.borrow().is_hidden() {
                            save_placement(&loop_desktop, window, cx);
                        }
                        let action = loop_tray
                            .borrow_mut()
                            .poll(view.state.unread_messages(), activate);
                        match action {
                            desktop::TrayAction::None => {}
                            desktop::TrayAction::Restore => {
                                cx.activate(true);
                                loop_tray.borrow_mut().restore(window);
                                // Restoring must not resume a talk that was held when the window hid.
                                let release = view.state.release_talk();
                                view.dispatch(release, cx);
                                let commands = view.state.set_hidden_in_tray(false);
                                view.dispatch(commands, cx);
                            }
                            desktop::TrayAction::Quit => {
                                loop_tray.borrow_mut().shutdown();
                                cx.quit();
                            }
                        }
                        let behind = loop_tray.borrow().is_hidden() || !window.is_window_active();
                        for alert in view.state.take_alerts() {
                            match alert {
                                Alert::Show(notice) if behind => notifier.show(notice),
                                Alert::Show(_) => {}
                                Alert::Withdraw(tag) => notifier.withdraw(&tag),
                            }
                        }
                        let said = view
                            .state
                            .cues
                            .said
                            .as_ref()
                            .map(|(words, _)| words.clone());
                        let cues = view.state.take_cues(std::time::Instant::now(), !behind);
                        view.dispatch(cues, cx);
                        if view.state.cues.said.as_ref().map(|(words, _)| words) != said.as_ref() {
                            // A screen reader hears it from the tree of the next picture.
                            cx.notify();
                        }
                        for tag in &clicked {
                            let cmds = view.state.open_alert(tag);
                            view.dispatch(cmds, cx);
                        }
                        // After any restore: route forwarded links (server/channel/invite). A link
                        // that arrives while the backend is still connecting stays pending.
                        for link in &links {
                            let cmds = view.state.offer_deep_link(link);
                            view.dispatch(cmds, cx);
                        }
                    });
                    if updated.is_err() {
                        break;
                    }
                }
            })
            .detach();
            #[cfg(feature = "shots")]
            let shown = !ui::shots::wanted();
            #[cfg(not(feature = "shots"))]
            let shown = true;
            if shown {
                cx.activate(true);
            }
            let commands = commands.clone();
            let quit_view = view.clone();
            cx.on_app_quit(move |cx| {
                if !tray.borrow().is_hidden() {
                    let _ = window.update(cx, |_, window, cx| save_placement(&desktop, window, cx));
                }
                // Quitting with push-to-talk held must not leave the backend transmitting.
                let restart = quit_view.update(cx, |view, cx| {
                    let release = view.state.release_talk();
                    view.dispatch(release, cx);
                    view.state.restart_wanted
                });
                if let Some(installed) = installed.as_ref() {
                    installed.works();
                }
                if restart.unwrap_or(false)
                    && let Err(error) = updates::restart_after_exit()
                {
                    eprintln!("Bridge has to be opened again by hand: {error}");
                }
                tray.borrow_mut().shutdown();
                let _ = commands.send(Command::Shutdown);
                async {}
            })
            .detach();
            #[cfg(feature = "shots")]
            ui::shots::run(window, cx);
            if let Some(secs) = exit_after {
                cx.spawn(async move |cx| {
                    cx.background_executor()
                        .timer(Duration::from_secs(secs))
                        .await;
                    let _ = cx.update(|cx| {
                        if let (Some(path), Ok(state)) =
                            (&dump, view.read_with(cx, |v, _| debug_state(v)))
                        {
                            let _ = std::fs::write(path, state);
                        }
                        cx.quit();
                    });
                })
                .detach();
            }
        });
    let shutdown = runtime.shutdown();
    drop(primary);
    match shutdown {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Bridge network shutdown failed: {error}");
            ExitCode::FAILURE
        }
    }
}

fn save_placement(desktop: &RefCell<desktop::Desktop>, window: &gpui::Window, app: &App) {
    if let Err(error) = desktop.borrow_mut().record_window(window, app) {
        eprintln!("could not save the window placement: {error}");
    }
}

fn acquire_instance(profile: Option<&Path>, forwarded: &[String]) -> std::io::Result<Instance> {
    let directory = match profile {
        Some(profile) => {
            std::fs::create_dir_all(profile)?;
            profile.canonicalize()?.join("instance")
        }
        None => single_instance::default_dir()
            .ok_or_else(|| std::io::Error::other("desktop runtime directory unavailable"))?
            .join("gpui"),
    };
    // Forward only a validated `bridge://` link (see the caller). Command-line login flags and
    // profile data stay in the process that received them.
    single_instance::acquire(&directory, "bridge-gpui", forwarded)
}

/// `$XDG_DATA_HOME/bridge-gpui` (or `~/.local/share/bridge-gpui`); `%LOCALAPPDATA%\bridge-gpui`;
/// `~/Library/Application Support/bridge-gpui`.
fn default_data_dir() -> Option<std::path::PathBuf> {
    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME")
            .map(|h| std::path::PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|d| !d.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share"))
            })
    };
    base.map(|b| b.join("bridge-gpui"))
}

fn debug_state(v: &ui::ClientView) -> String {
    let s = &v.state;
    let rows: Vec<String> = s
        .current_log()
        .map(|l| {
            l.rows
                .iter()
                .map(|r| format!("{}: {} [{:?}]", r.author, r.content, r.delivery))
                .collect()
        })
        .unwrap_or_default();
    format!(
        "me={:?}\nconn={:?}\nservers={:?}\nselected_server={:?}\nselected_channel={:?}\nrows={}\n{}\nerror={:?}\ncommands={}\n",
        s.me.as_ref().map(|u| &u.username),
        s.conn,
        s.servers.iter().map(|x| &x.name).collect::<Vec<_>>(),
        s.selected_server,
        s.selected_channel,
        rows.len(),
        rows.join("\n"),
        s.last_error,
        v.commands_sent
    )
}
