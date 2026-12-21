use bridge_gpui_client::state::{AppState, Command, ConnState, NetEvent};
use bridge_net::{Channel, Server};

pub fn servers_reply(cmds: &[Command], servers: Vec<Server>) -> NetEvent {
    let [Command::LoadServers { query }] = cmds else {
        panic!("{cmds:?}")
    };
    NetEvent::Servers {
        query: *query,
        result: Ok(servers),
    }
}

pub fn channels_reply(cmds: &[Command], expected_server: &str, channels: Vec<Channel>) -> NetEvent {
    let [Command::LoadChannels { query, server_id }] = cmds else {
        panic!("{cmds:?}")
    };
    assert_eq!(server_id, expected_server);
    NetEvent::Channels {
        query: *query,
        server_id: server_id.clone(),
        result: Ok(channels),
    }
}

#[allow(dead_code)]
pub fn refresh_after_reconnect(
    state: &mut AppState,
    servers: Vec<Server>,
    server_id: &str,
    channels: Vec<Channel>,
) -> Vec<Command> {
    let reload = state.apply(NetEvent::Connection(ConnState::Online));
    let probe = state.apply(servers_reply(&reload, servers));
    state.apply(channels_reply(&probe, server_id, channels))
}
