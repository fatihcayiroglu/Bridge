//! A network cable between a client and the server that a test can pull out.
#![allow(dead_code)] // Each test program uses a part of it.

use std::{
    io::{Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    sync::{Arc, Mutex},
    thread,
};

#[derive(Default)]
struct Line {
    out: bool,
    streams: Vec<TcpStream>,
    /// Bytes from the client to the server.
    sent: u64,
    /// The cable comes out by itself once this much was sent.
    limit: Option<u64>,
}

impl Line {
    fn pull(&mut self) {
        self.out = true;
        for stream in self.streams.drain(..) {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

#[derive(Clone, Default)]
pub struct Cable(Arc<Mutex<Line>>);

impl Cable {
    /// An address that leads to `server` for as long as the cable is in.
    pub fn to(&self, server: &str) -> String {
        let server = server.strip_prefix("http://").unwrap().to_owned();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let cable = self.clone();
        thread::spawn(move || {
            for near in listener.incoming().map_while(Result::ok) {
                let far = TcpStream::connect(&server).unwrap();
                let mut line = cable.0.lock().unwrap();
                if line.out {
                    continue; // Both ends are dropped.
                }
                for (from, to, up) in [(&near, &far, true), (&far, &near, false)] {
                    let (from, to) = (from.try_clone().unwrap(), to.try_clone().unwrap());
                    line.streams.push(from.try_clone().unwrap());
                    let cable = cable.clone();
                    thread::spawn(move || cable.carry(from, to, up));
                }
            }
        });
        address
    }

    fn carry(&self, mut from: TcpStream, mut to: TcpStream, up: bool) {
        let mut piece = [0; 16 * 1024];
        while let Ok(n @ 1..) = from.read(&mut piece) {
            if to.write_all(&piece[..n]).is_err() {
                break;
            }
            if up {
                let mut line = self.0.lock().unwrap();
                line.sent += n as u64;
                if line.limit.is_some_and(|limit| line.sent >= limit) {
                    line.limit = None;
                    line.pull();
                }
            }
        }
        let _ = to.shutdown(Shutdown::Both);
    }

    pub fn pull(&self) {
        self.0.lock().unwrap().pull();
    }

    pub fn pull_after(&self, bytes: u64) {
        let mut line = self.0.lock().unwrap();
        line.limit = Some(line.sent + bytes);
    }

    pub fn plug_in(&self) {
        self.0.lock().unwrap().out = false;
    }

    pub fn sent(&self) -> u64 {
        self.0.lock().unwrap().sent
    }
}
