//! Native backend and reducer journey against a real Bridge server and SFU.
//! Run explicitly with `BRIDGE_G6_URL` pointing to a disposable loopback lab and the private
//! `scripts/audio-fixture.sh` PipeWire environment. Three temporary accounts use actual login,
//! room admission and production Chess messages. The fixture has no physical media inputs.

use std::{
    env, thread,
    time::{Duration, Instant},
};

use bridge_gpui_client::{
    backend::{BackendLink, Credentials, NetworkRuntime, start_network},
    state::{AppState, ChessPromotion, ChessState, Command, VoicePhase},
    video::VideoTiles,
};
use bridge_net::{Api, random_id};

struct Client {
    state: AppState,
    link: BackendLink,
    runtime: NetworkRuntime,
}

impl Client {
    fn connect(base: &str, username: String, password: &str) -> Self {
        let credentials = Credentials {
            base_url: base.to_owned(),
            username,
            password: password.to_owned(),
        };
        let (tiles, _) = VideoTiles::new();
        let (link, runtime) = start_network(credentials, tiles).expect("start native network");
        Self {
            state: AppState::default(),
            link,
            runtime,
        }
    }

    fn send(&self, commands: Vec<Command>) {
        for command in commands {
            self.link
                .commands
                .send(command)
                .expect("native command channel");
        }
    }

    fn pump(&mut self) {
        for _ in 0..64 {
            let Ok(event) = self.link.events.try_recv() else {
                break;
            };
            let commands = self.state.apply(event);
            self.send(commands);
        }
    }

    fn position(&self) -> Option<&ChessState> {
        self.state.chess.as_ref()?.game.as_ref()
    }

    fn in_voice(&self, channel_id: &str) -> bool {
        self.state.voice.as_ref().is_some_and(|voice| {
            voice.channel_id == channel_id && voice.phase == VoicePhase::Connected
        })
    }
}

fn wait(clients: &mut [Client], phase: &str, ready: impl Fn(&[Client]) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(40);
    loop {
        for client in clients.iter_mut() {
            client.pump();
        }
        if ready(clients) {
            println!("CHESS_PHASE_PASS {phase}");
            return;
        }
        assert!(
            Instant::now() < deadline,
            "native Chess fixture timed out during {phase}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

fn fixture(base: &str, names: &[String; 3], password: &str) -> (String, String, String) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let api = Api::new(base).expect("isolated fixture endpoint");
        let host = api
            .register(&names[0], password, "Chess White")
            .await
            .expect("register host");
        let server = api
            .create_server(&host.token, "Native Chess Fixture")
            .await
            .expect("create server");
        let voice = api
            .create_channel_of_kind(&host.token, &server.id, "chess-room", "voice")
            .await
            .expect("create voice room");
        let rematch = api
            .create_channel_of_kind(&host.token, &server.id, "chess-rematch", "voice")
            .await
            .expect("create second voice room");
        for (name, label) in names[1..].iter().zip(["Chess Black", "Chess Spectator"]) {
            let guest = api
                .register(name, password, label)
                .await
                .expect("register guest");
            let invite = api
                .create_invite(&host.token, &server.id)
                .await
                .expect("create invite");
            api.use_invite(&guest.token, &invite)
                .await
                .expect("redeem invite");
        }
        (server.id, voice.id, rematch.id)
    })
}

fn play(
    clients: &mut [Client],
    player: usize,
    from: (usize, usize),
    to: (usize, usize),
    next_turn: &str,
    piece: &str,
) {
    let commands = clients[player].state.chess_move(from, to);
    assert!(
        !commands.is_empty(),
        "player {player} must send {from:?} to {to:?}"
    );
    clients[player].send(commands);
    wait(
        clients,
        &format!("broadcast move {from:?} to {to:?}"),
        |clients| {
            clients.iter().all(|client| {
                client.position().is_some_and(|game| {
                    game.turn == next_turn
                        && game.board[from.0 * 8 + from.1].is_none()
                        && game.board[to.0 * 8 + to.1].as_deref() == Some(piece)
                })
            })
        },
    );
}

#[test]
fn native_chess_admits_both_players_and_a_spectator() {
    let base = env::var("BRIDGE_G6_URL").expect("disposable loopback lab URL");
    assert!(
        base.strip_prefix("http://localhost:")
            .or_else(|| base.strip_prefix("http://127.0.0.1:"))
            .is_some_and(|port| port.parse::<u16>().is_ok_and(|port| port != 0))
    );
    assert_eq!(env::var("BRIDGE_AUDIO_FIXTURE").as_deref(), Ok("1"));
    let unique = random_id("g6");
    let names = ["g6w", "g6b", "g6s"].map(|prefix| format!("{prefix}{}", &unique[3..13]));
    let password = random_id("G6test!");
    let (server, voice, rematch) = fixture(&base, &names, &password);
    let mut clients: Vec<_> = names
        .iter()
        .map(|name| Client::connect(&base, name.clone(), &password))
        .collect();

    wait(&mut clients, "authenticated channel discovery", |clients| {
        clients.iter().all(|client| {
            client.state.me.is_some()
                && client.state.selected_server.as_deref() == Some(server.as_str())
                && client
                    .state
                    .voice_channels(&server)
                    .iter()
                    .any(|channel| channel.id == voice)
        })
    });
    for client in &mut clients {
        let commands = client.state.join_voice(&voice);
        assert!(
            !commands.is_empty(),
            "the client must join the real voice room"
        );
        client.send(commands);
    }
    wait(&mut clients, "real SFU admission", |clients| {
        clients.iter().all(|client| client.in_voice(&voice))
    });

    let start = clients[0].state.start_chess();
    assert!(!start.is_empty(), "the host must send a real start request");
    clients[0].send(start);
    wait(
        &mut clients,
        "White's seat and session discovery",
        |clients| {
            clients[0]
                .state
                .chess
                .as_ref()
                .is_some_and(|chess| chess.color.as_deref() == Some("w"))
                && clients[1..].iter().all(|client| {
                    client.state.voice_activity.as_ref().is_some_and(|session| {
                        session.activity_id == "chess" && session.channel_id == voice
                    })
                })
        },
    );

    let join = clients[1].state.join_chess();
    assert!(!join.is_empty(), "Black must join the existing session");
    clients[1].send(join);
    wait(&mut clients, "Black's seat", |clients| {
        clients[1]
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.color.as_deref() == Some("b"))
    });

    let join = clients[2].state.join_chess();
    assert!(!join.is_empty(), "spectator must join the existing session");
    clients[2].send(join);
    wait(&mut clients, "spectator board snapshot", |clients| {
        clients[2]
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.color.is_none() && chess.game.is_some())
    });
    wait(
        &mut clients,
        "one server-issued activity session for all three accounts",
        |clients| {
            let Some(host) = clients[0].state.voice_activity.as_ref() else {
                return false;
            };
            clients.iter().all(|client| {
                client
                    .state
                    .voice_activity
                    .as_ref()
                    .is_some_and(|activity| {
                        activity.session_id == host.session_id && activity.participants.len() == 3
                    })
                    && client
                        .state
                        .chess
                        .as_ref()
                        .is_some_and(|chess| chess.session_id == host.session_id)
            })
        },
    );
    assert!(clients[2].state.chess_move((6, 4), (4, 4)).is_empty());

    play(&mut clients, 0, (6, 4), (4, 4), "b", "wP");
    play(&mut clients, 1, (1, 4), (3, 4), "w", "bP");

    let white_id = clients[0].state.me.as_ref().unwrap().id.clone();
    let offer = clients[0].state.offer_chess_draw();
    assert!(!offer.is_empty());
    clients[0].send(offer);
    wait(
        &mut clients,
        "White's draw offer reaches all three clients",
        |clients| {
            clients.iter().all(|client| {
                client
                    .state
                    .chess
                    .as_ref()
                    .and_then(|chess| chess.draw_offered_by.as_deref())
                    == Some(white_id.as_str())
            })
        },
    );
    let session_id = clients[0].state.chess.as_ref().unwrap().session_id.clone();
    let position = clients[0].position().unwrap().clone();
    let departing = clients.remove(1);
    let black_id = departing.state.me.as_ref().unwrap().id.clone();
    departing
        .runtime
        .shutdown()
        .expect("disconnect Black's native session");
    wait(
        &mut clients,
        "Black leaves while White and the spectator keep the game",
        |clients| {
            clients.iter().all(|client| {
                client.position() == Some(&position)
                    && client
                        .state
                        .voice_activity
                        .as_ref()
                        .is_some_and(|activity| {
                            activity.session_id == session_id
                                && activity.participants.len() == 2
                                && !activity.participants.contains(&black_id)
                        })
            })
        },
    );
    clients.insert(1, Client::connect(&base, names[1].clone(), &password));
    wait(
        &mut clients,
        "Black reconnects with the original account",
        |clients| {
            let black = &clients[1].state;
            black
                .me
                .as_ref()
                .is_some_and(|account| account.id == black_id)
                && black.selected_server.as_deref() == Some(server.as_str())
                && black
                    .voice_channels(&server)
                    .iter()
                    .any(|channel| channel.id == voice)
        },
    );
    let join = clients[1].state.join_voice(&voice);
    assert!(!join.is_empty());
    clients[1].send(join);
    wait(
        &mut clients,
        "Black rediscovers the original activity after reconnect",
        |clients| {
            clients[1].in_voice(&voice)
                && clients[1]
                    .state
                    .voice_activity
                    .as_ref()
                    .is_some_and(|activity| activity.session_id == session_id)
        },
    );
    assert!(clients[1].position().is_none());
    let join = clients[1].state.join_chess();
    assert!(!join.is_empty());
    clients[1].send(join);
    let mut restored_position = position.clone();
    restored_position.draw_offered_by = Some(white_id.clone());
    wait(
        &mut clients,
        "Black regains the seat, exact board and pending draw offer from the server",
        |clients| {
            clients[1].position() == Some(&restored_position)
                && clients[1].state.chess.as_ref().is_some_and(|chess| {
                    chess.color.as_deref() == Some("b")
                        && chess.draw_offered_by.as_deref() == Some(white_id.as_str())
                })
        },
    );

    for (player, from, to, next, piece) in [
        (0, (6, 0), (4, 0), "b", "wP"), // a2–a4
        (1, (1, 7), (2, 7), "w", "bP"), // h7–h6
        (0, (4, 0), (3, 0), "b", "wP"), // a4–a5
        (1, (2, 7), (3, 7), "w", "bP"), // h6–h5
        (0, (3, 0), (2, 0), "b", "wP"), // a5–a6
        (1, (3, 7), (4, 7), "w", "bP"), // h5–h4
        (0, (2, 0), (1, 1), "b", "wP"), // a6 takes b7
        (1, (4, 7), (5, 7), "w", "bP"), // h4–h3
    ] {
        play(&mut clients, player, from, to, next, piece);
    }
    assert!(
        clients[0].state.chess_move((1, 1), (0, 0)).is_empty(),
        "promotion waits for a choice"
    );
    assert!(
        clients[0]
            .state
            .chess
            .as_ref()
            .unwrap()
            .pending_promotion
            .is_some()
    );
    let promotion = clients[0]
        .state
        .choose_chess_promotion(ChessPromotion::Knight);
    assert!(!promotion.is_empty());
    clients[0].send(promotion);
    wait(
        &mut clients,
        "server applies a Knight underpromotion to every board",
        |clients| {
            clients.iter().all(|client| {
                client.position().is_some_and(|game| {
                    game.turn == "b"
                        && game.board[0].as_deref() == Some("wN")
                        && game.board[9].is_none()
                })
            })
        },
    );

    let position = clients[1].position().unwrap().clone();
    let invalid = clients[1].state.chess_move((5, 7), (7, 7));
    assert!(
        !invalid.is_empty(),
        "the server receives Black's illegal h3 to h1 move"
    );
    clients[1].send(invalid);
    wait(&mut clients, "server rejects the illegal move", |clients| {
        clients[1]
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.notice.as_deref() == Some("Yasadışı hamle."))
    });
    assert!(
        clients
            .iter()
            .all(|client| client.position() == Some(&position))
    );

    let offer = clients[0].state.offer_chess_draw();
    assert!(!offer.is_empty());
    clients[0].send(offer);
    wait(&mut clients, "draw offer", |clients| {
        clients[1]
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.draw_offered_by.is_some())
    });
    assert!(clients[2].state.accept_chess_draw().is_empty());
    let accept = clients[1].state.accept_chess_draw();
    assert!(!accept.is_empty());
    clients[1].send(accept);
    wait(&mut clients, "authoritative draw", |clients| {
        clients.iter().all(|client| {
            client
                .state
                .chess
                .as_ref()
                .and_then(|chess| chess.game.as_ref())
                .is_some_and(|game| game.game_over && game.result.as_deref() == Some("draw"))
        })
    });

    for client in &mut clients[..2] {
        let join = client.state.join_voice(&rematch);
        assert!(!join.is_empty());
        client.send(join);
    }
    wait(
        &mut clients,
        "both players switch to the fresh voice room",
        |clients| {
            clients[..2]
                .iter()
                .all(|client| client.in_voice(&rematch) && client.position().is_none())
        },
    );
    let start = clients[0].state.start_chess();
    assert!(!start.is_empty());
    clients[0].send(start);
    wait(
        &mut clients,
        "fresh Chess session in the second room",
        |clients| {
            clients[0].state.chess.as_ref().is_some_and(|chess| {
                chess.session_id != session_id && chess.color.as_deref() == Some("w")
            }) && clients[1]
                .state
                .voice_activity
                .as_ref()
                .is_some_and(|activity| activity.channel_id == rematch)
        },
    );
    let join = clients[1].state.join_chess();
    assert!(!join.is_empty());
    clients[1].send(join);
    wait(&mut clients, "Black takes the rematch seat", |clients| {
        clients[1]
            .state
            .chess
            .as_ref()
            .is_some_and(|chess| chess.color.as_deref() == Some("b"))
    });
    let resign = clients[0].state.resign_chess();
    assert!(!resign.is_empty());
    clients[0].send(resign);
    wait(
        &mut clients,
        "server awards Black the game after White resigns",
        |clients| {
            clients[..2].iter().all(|client| {
                client
                    .position()
                    .is_some_and(|game| game.game_over && game.result.as_deref() == Some("b"))
            })
        },
    );
    wait(
        &mut clients,
        "the original room's spectator never receives the rematch board",
        |clients| {
            clients[2].in_voice(&voice)
                && clients[2].state.chess.is_none()
                && clients[2].state.voice_activity.is_none()
        },
    );
    for client in clients {
        client
            .runtime
            .shutdown()
            .expect("voice and signaling shutdown");
    }
}
