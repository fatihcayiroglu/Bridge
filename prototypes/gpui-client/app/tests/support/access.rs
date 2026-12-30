use bridge_gpui_client::state::{AppState, Command, ConnState, NetEvent};
use bridge_net::{Channel, ChannelList, Server};

pub fn servers_reply(cmds: &[Command], servers: Vec<Server>) -> NetEvent {
    let [Command::LoadServers { query }] = cmds else {
        panic!("{cmds:?}")
    };
    NetEvent::Servers {
        query: *query,
        result: Ok(servers),
    }
}

/// In the order given, not the one of their positions.
pub fn channels_reply(
    cmds: &[Command],
    expected_server: &str,
    mut channels: Vec<Channel>,
) -> NetEvent {
    channels.iter_mut().for_each(|c| c.section.clear());
    let [Command::LoadChannels { query, server_id }] = cmds else {
        panic!("{cmds:?}")
    };
    assert_eq!(server_id, expected_server);
    NetEvent::Channels {
        query: *query,
        server_id: server_id.clone(),
        result: Ok(ChannelList {
            channels,
            categories: vec![],
        }),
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
