//! SDP synthesis for mediasoup WebRtcTransports (ported from prototypes/gpui-spikes/media-join,
//! which proved it against mediasoup 3.31). The recv side carries every consumer of this peer as
//! one BUNDLEd m-section, like mediasoup-client's RemoteSdp, because the server allows exactly one
//! recv transport per peer.

use serde_json::Value;

use crate::{Result, VoiceError};

pub const OPUS_PT: u8 = 111;
pub const OPUS_FMTP: &str = "minptime=10;useinbandfec=1";

fn bad(what: &str) -> VoiceError {
    VoiceError::Protocol(what.to_string())
}

pub fn sdp_attr<'a>(sdp: &'a str, prefix: &str) -> Option<&'a str> {
    sdp.lines().find_map(|l| l.trim_end().strip_prefix(prefix))
}

/// Our DTLS parameters for `sfu:connect-transport`. With `actpass` (we offered, or webrtc-rs
/// answered actpass) we are the DTLS client, as mediasoup-client assumes.
pub fn local_dtls_parameters(sdp: &str) -> Result<Value> {
    let fp = sdp_attr(sdp, "a=fingerprint:").ok_or_else(|| bad("no fingerprint in local SDP"))?;
    let (alg, value) = fp.split_once(' ').ok_or_else(|| bad("bad fingerprint"))?;
    let role = match sdp_attr(sdp, "a=setup:") {
        Some("passive") => "server",
        _ => "client",
    };
    Ok(serde_json::json!({ "role": role, "fingerprints": [{ "algorithm": alg, "value": value }] }))
}

fn transport_block(transport: &Value) -> Result<String> {
    let ice = &transport["iceParameters"];
    let mut s = format!(
        "a=ice-ufrag:{}\r\na=ice-pwd:{}\r\n",
        ice["usernameFragment"]
            .as_str()
            .ok_or_else(|| bad("ufrag"))?,
        ice["password"].as_str().ok_or_else(|| bad("pwd"))?
    );
    let mut any = false;
    let mut skipped_unspecified = false;
    for c in transport["iceCandidates"]
        .as_array()
        .ok_or_else(|| bad("candidates"))?
    {
        if c["protocol"].as_str() != Some("udp") {
            continue;
        }
        let addr = c["address"]
            .as_str()
            .or(c["ip"].as_str())
            .ok_or_else(|| bad("candidate address"))?;
        // A listen-all address advertised as a candidate is unreachable: checks sent there are
        // answered from the real interface address and never match the pair (ICE stalls).
        if addr
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_unspecified())
        {
            skipped_unspecified = true;
            continue;
        }
        s += &format!(
            "a=candidate:{} 1 udp {} {} {} typ host\r\n",
            c["foundation"].as_str().unwrap_or("1"),
            c["priority"],
            addr,
            c["port"]
        );
        any = true;
    }
    if !any && skipped_unspecified {
        return Err(bad(
            "server advertised only unroutable (unspecified) UDP ICE candidates; \
             the SFU needs MEDIASOUP_LISTEN_IP or MEDIASOUP_ANNOUNCED_IP",
        ));
    }
    if !any {
        return Err(bad("transport has no UDP candidate"));
    }
    s += "a=end-of-candidates\r\n";
    Ok(s)
}

fn fingerprint(transport: &Value) -> Result<String> {
    let fps = transport["dtlsParameters"]["fingerprints"]
        .as_array()
        .ok_or_else(|| bad("fingerprints"))?;
    let fp = fps
        .iter()
        .find(|f| f["algorithm"] == "sha-256")
        .ok_or_else(|| bad("no sha-256 fingerprint"))?;
    Ok(format!(
        "a=fingerprint:sha-256 {}\r\n",
        fp["value"].as_str().unwrap_or_default()
    ))
}

/// Remote description of a data-only transport (Controller Pass): an answer with `setup` "passive"
/// or an offer with "actpass". 5000 is mediasoup's fixed SCTP port.
pub fn data_section(transport: &Value, mid: &str, setup: &str) -> Result<String> {
    Ok(format!(
        "v=0\r\no=mediasoup 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=ice-lite\r\na=group:BUNDLE {mid}\r\n{}\
m=application 7 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 127.0.0.1\r\n{}a=setup:{setup}\r\na=mid:{mid}\r\n\
a=sctp-port:5000\r\na=max-message-size:1024\r\n",
        fingerprint(transport)?,
        transport_block(transport)?
    ))
}

/// Remote answer for the send transport (one Opus m-section).
pub fn send_answer(transport: &Value, mid: &str) -> Result<String> {
    send_answer_sections(transport, &[SendSection::audio(mid)])
}

pub const VP8_PT: u8 = 96;
pub const H264_PT: u8 = 97;
/// What the router of the server says of its H.264 (config.ts).
pub const H264_FMTP: &str =
    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f";
/// RTCP feedback we offer and accept for VP8 (what mediasoup's router supports for video).
pub const VIDEO_RTCP_FB: [(&str, &str); 3] = [("nack", ""), ("nack", "pli"), ("ccm", "fir")];
pub const MID_EXT_URI: &str = "urn:ietf:params:rtp-hdrext:sdes:mid";

/// One m-section of our send PeerConnection, in offer order.
#[derive(Debug, Clone, PartialEq)]
pub struct SendSection {
    pub mid: String,
    /// `None` for the Opus section; for video the payload type and the extmap id of the
    /// sdes:mid RTP header extension our offer chose (the server's encoding normalisation drops
    /// the SSRC of a single-encoding video producer, so mediasoup can only route it by MID).
    pub video: Option<(u8, Option<u8>)>,
}

impl SendSection {
    pub fn audio(mid: &str) -> Self {
        Self {
            mid: mid.to_string(),
            video: None,
        }
    }
}

/// Remote answer for the send transport: every section we offer, BUNDLEd, all recvonly on the SFU.
pub fn send_answer_sections(transport: &Value, sections: &[SendSection]) -> Result<String> {
    if sections.is_empty() {
        return Err(bad("send answer without sections"));
    }
    let mids: Vec<&str> = sections.iter().map(|s| s.mid.as_str()).collect();
    let mut s = format!(
        "v=0\r\no=mediasoup 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=ice-lite\r\na=group:BUNDLE {}\r\na=msid-semantic: WMS *\r\n{}",
        mids.join(" "),
        fingerprint(transport)?
    );
    let ice = transport_block(transport)?;
    for sec in sections {
        match sec.video {
            None => {
                s += &format!(
                    "m=audio 7 UDP/TLS/RTP/SAVPF {OPUS_PT}\r\nc=IN IP4 127.0.0.1\r\na=rtcp:9 IN IP4 0.0.0.0\r\n{ice}a=setup:passive\r\na=mid:{mid}\r\n\
a=recvonly\r\na=rtcp-mux\r\na=rtpmap:{OPUS_PT} opus/48000/2\r\na=fmtp:{OPUS_PT} {OPUS_FMTP}\r\n",
                    mid = sec.mid
                );
            }
            Some((pt, mid_ext)) => {
                // The one that is sent comes first. The other is named too: the library asks only
                // the sections it has seen what may be sent in a later one.
                let other = VP8_PT + H264_PT - pt;
                s += &format!(
                    "m=video 7 UDP/TLS/RTP/SAVPF {pt} {other}\r\nc=IN IP4 127.0.0.1\r\na=rtcp:9 IN IP4 0.0.0.0\r\n{ice}a=setup:passive\r\na=mid:{mid}\r\n",
                    mid = sec.mid
                );
                if let Some(id) = mid_ext {
                    s += &format!("a=extmap:{id} {MID_EXT_URI}\r\n");
                }
                s += "a=recvonly\r\na=rtcp-mux\r\na=rtcp-rsize\r\n";
                for pt in [pt, other] {
                    s += &match pt {
                        H264_PT => {
                            format!("a=rtpmap:{pt} H264/90000\r\na=fmtp:{pt} {H264_FMTP}\r\n")
                        }
                        _ => format!("a=rtpmap:{pt} VP8/90000\r\n"),
                    };
                    for (typ, param) in VIDEO_RTCP_FB {
                        let feedback = format!("{typ} {param}");
                        s += &format!("a=rtcp-fb:{pt} {}\r\n", feedback.trim_end());
                    }
                }
            }
        }
    }
    Ok(s)
}

/// What our local offer says about one m-section (found by its `a=mid`).
#[derive(Debug, Clone, PartialEq)]
pub struct LocalSection {
    pub ssrc: u32,
    pub cname: String,
    pub mid_ext: Option<u8>,
}

/// Find the SSRC, CNAME and sdes:mid extmap id of the m-section with `mid` in a local SDP.
pub fn local_section(sdp: &str, mid: &str) -> Result<LocalSection> {
    let section = sdp
        .split("\r\nm=")
        .skip(1)
        .find(|sec| sec.lines().any(|l| l.trim_end() == format!("a=mid:{mid}")))
        .ok_or_else(|| bad("local offer has no section for the new mid"))?;
    let ssrc = section
        .lines()
        .find_map(|l| {
            l.strip_prefix("a=ssrc:")
                .and_then(|r| r.split_whitespace().next())
                .and_then(|v| v.parse().ok())
        })
        .ok_or_else(|| bad("no ssrc in local section"))?;
    let cname = section
        .lines()
        .find_map(|l| {
            l.strip_prefix("a=ssrc:")
                .and_then(|r| r.split_once(" cname:"))
                .map(|(_, c)| c.trim().to_string())
        })
        .unwrap_or_else(|| "bridge-gpui".into());
    let mid_ext = section.lines().find_map(|l| {
        let rest = l.trim_end().strip_prefix("a=extmap:")?;
        let (id, uri) = rest.split_once(' ')?;
        (uri.split_whitespace().next() == Some(MID_EXT_URI))
            .then(|| id.split('/').next()?.parse().ok())?
    });
    Ok(LocalSection {
        ssrc,
        cname,
        mid_ext,
    })
}

/// The mid of the last m-section of a local SDP (a transceiver just added).
pub fn last_mid(sdp: &str) -> Option<String> {
    sdp.lines()
        .rev()
        .filter_map(|l| l.trim_end().strip_prefix("a=mid:"))
        .next()
        .map(str::to_string)
}

/// One consumer as the server described it in `sfu:consumed`.
#[derive(Debug, Clone, PartialEq)]
pub struct ConsumerDesc {
    pub consumer_id: String,
    pub producer_id: String,
    pub mid: String,
    pub pt: u64,
    pub ssrc: u64,
    pub cname: String,
    pub fmtp: String,
    /// `audio` or `video` (the m-section type).
    pub media: String,
    /// rtpmap encoding, e.g. `opus/48000/2` or `VP8/90000`.
    pub rtpmap: String,
    /// `a=rtcp-fb` values for the payload type, e.g. `nack pli`.
    pub rtcp_fb: Vec<String>,
    /// The producer closed (`sfu:producer-closed`): the m-section stays in the BUNDLE (mids are
    /// never reused) but is `inactive` with no SSRC, as mediasoup-client's RemoteSdp does.
    pub closed: bool,
}

impl ConsumerDesc {
    pub fn from_consumed(consumed: &Value, fallback_mid: usize) -> Result<Self> {
        let rtp = &consumed["rtpParameters"];
        let codec = &rtp["codecs"][0];
        let fmtp = codec["parameters"]
            .as_object()
            .map(|o| {
                // Sorted explicitly: serde_json's Map iterates in insertion order when any crate in
                // the build enables `preserve_order` (feature unification), alphabetically otherwise.
                let mut params: Vec<String> = o
                    .iter()
                    .map(|(k, v)| format!("{k}={}", v.to_string().trim_matches('"')))
                    .collect();
                params.sort();
                params.join(";")
            })
            .unwrap_or_default();
        let mime = codec["mimeType"].as_str().ok_or_else(|| bad("mimeType"))?;
        let (media, name) = mime.split_once('/').ok_or_else(|| bad("mimeType"))?;
        if media != "audio" && media != "video" {
            return Err(bad("consumer media kind"));
        }
        let clock = codec["clockRate"]
            .as_u64()
            .ok_or_else(|| bad("clockRate"))?;
        let rtpmap = match codec["channels"].as_u64() {
            Some(ch) if media == "audio" && ch > 1 => format!("{name}/{clock}/{ch}"),
            _ => format!("{name}/{clock}"),
        };
        let rtcp_fb = codec["rtcpFeedback"]
            .as_array()
            .map(|fbs| {
                fbs.iter()
                    .filter_map(|fb| {
                        let typ = fb["type"].as_str()?;
                        Some(match fb["parameter"].as_str() {
                            Some(p) if !p.is_empty() => format!("{typ} {p}"),
                            _ => typ.to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(Self {
            media: media.to_string(),
            rtpmap,
            rtcp_fb,
            consumer_id: consumed["consumerId"]
                .as_str()
                .ok_or_else(|| bad("consumerId"))?
                .to_string(),
            producer_id: consumed["producerId"]
                .as_str()
                .ok_or_else(|| bad("producerId"))?
                .to_string(),
            mid: rtp["mid"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| fallback_mid.to_string()),
            pt: codec["payloadType"]
                .as_u64()
                .ok_or_else(|| bad("payloadType"))?,
            ssrc: rtp["encodings"][0]["ssrc"]
                .as_u64()
                .ok_or_else(|| bad("ssrc"))?,
            cname: rtp["rtcp"]["cname"]
                .as_str()
                .unwrap_or("bridge")
                .to_string(),
            fmtp,
            closed: false,
        })
    }
}

/// Remote offer for the recv transport carrying every consumer (BUNDLE).
pub fn recv_offer(transport: &Value, consumers: &[ConsumerDesc], version: u32) -> Result<String> {
    if consumers.is_empty() {
        return Err(bad("recv offer without consumers"));
    }
    let mids: Vec<&str> = consumers.iter().map(|c| c.mid.as_str()).collect();
    let mut s = format!(
        "v=0\r\no=mediasoup 2 {version} IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=ice-lite\r\na=group:BUNDLE {}\r\na=msid-semantic: WMS *\r\n{}",
        mids.join(" "),
        fingerprint(transport)?
    );
    let ice = transport_block(transport)?;
    for c in consumers {
        let fb: String = c
            .rtcp_fb
            .iter()
            .map(|f| format!("a=rtcp-fb:{} {f}\r\n", c.pt))
            .collect();
        let fmtp = if c.fmtp.is_empty() {
            String::new()
        } else {
            format!("a=fmtp:{} {}\r\n", c.pt, c.fmtp)
        };
        let head = format!(
            "m={media} 7 UDP/TLS/RTP/SAVPF {pt}\r\nc=IN IP4 127.0.0.1\r\na=rtcp:9 IN IP4 0.0.0.0\r\n{ice}a=setup:actpass\r\na=mid:{mid}\r\n",
            media = c.media,
            pt = c.pt,
            mid = c.mid,
        );
        let codec = format!(
            "a=rtcp-mux\r\na=rtpmap:{pt} {map}\r\n{fmtp}{fb}",
            pt = c.pt,
            map = c.rtpmap
        );
        if c.closed {
            s += &format!("{head}a=inactive\r\n{codec}");
            continue;
        }
        s += &format!(
            "{head}a=sendonly\r\n{codec}a=msid:bridge-{pid} {cid}\r\na=ssrc:{ssrc} cname:{cname}\r\na=ssrc:{ssrc} msid:bridge-{pid} {cid}\r\n",
            pid = c.producer_id,
            cid = c.consumer_id,
            ssrc = c.ssrc,
            cname = c.cname,
        );
    }
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn transport() -> Value {
        json!({
            "iceParameters": {"usernameFragment": "uf", "password": "pw"},
            "iceCandidates": [
                {"foundation": "udpcandidate", "priority": 1076302079u64, "address": "127.0.0.1", "protocol": "udp", "port": 40001},
                {"foundation": "tcpcandidate", "priority": 1076276479u64, "address": "127.0.0.1", "protocol": "tcp", "port": 40002}
            ],
            "dtlsParameters": {"fingerprints": [{"algorithm": "sha-256", "value": "AB:CD"}], "role": "auto"}
        })
    }

    fn consumed(n: u64) -> Value {
        json!({"consumerId": format!("c{n}"), "producerId": format!("p{n}"), "kind": "audio",
            "rtpParameters": {"mid": n.to_string(), "codecs": [{"mimeType": "audio/opus", "payloadType": 100, "clockRate": 48000, "channels": 2,
                "parameters": {"useinbandfec": 1, "minptime": 10}}], "encodings": [{"ssrc": 1000 + n}], "rtcp": {"cname": "x"}}})
    }

    #[test]
    fn recv_offer_bundles_every_consumer_and_keeps_udp_only() {
        let cs: Vec<ConsumerDesc> = (0..3)
            .map(|n| ConsumerDesc::from_consumed(&consumed(n), 0).unwrap())
            .collect();
        let sdp = recv_offer(&transport(), &cs, 3).unwrap();
        assert!(sdp.contains("a=group:BUNDLE 0 1 2\r\n"));
        assert_eq!(sdp.matches("m=audio").count(), 3);
        assert!(sdp.contains("a=ssrc:1002 cname:x"));
        assert!(sdp.contains("a=fmtp:100 minptime=10;useinbandfec=1"));
        let candidates: Vec<_> = sdp
            .lines()
            .filter_map(|line| line.strip_prefix("a=candidate:"))
            .collect();
        assert_eq!(
            candidates.len(),
            3,
            "each bundled section carries the UDP candidate"
        );
        assert!(
            candidates.iter().all(|candidate| {
                let fields: Vec<_> = candidate.split_whitespace().collect();
                fields.get(2..6) == Some(&["udp", "1076302079", "127.0.0.1", "40001"])
            }),
            "a candidate from the TCP fixture reached the receive offer"
        );

        let mut tcp_only = transport();
        tcp_only["iceCandidates"] = json!([tcp_only["iceCandidates"][1].clone()]);
        assert!(
            recv_offer(&tcp_only, &cs, 3).is_err(),
            "UDP-only support rejects a TCP-only transport"
        );
        assert!(
            sdp.contains("o=mediasoup 2 3 IN IP4"),
            "session version increments per renegotiation"
        );
    }

    #[test]
    fn dtls_role_and_send_answer() {
        let local = "v=0\r\na=fingerprint:sha-256 11:22\r\na=setup:actpass\r\n";
        let d = local_dtls_parameters(local).unwrap();
        assert_eq!(d["role"], "client");
        assert_eq!(d["fingerprints"][0]["value"], "11:22");
        let a = send_answer(&transport(), "0").unwrap();
        assert!(
            a.contains("a=setup:passive") && a.contains("a=recvonly") && a.contains("a=ice-lite")
        );
        assert!(recv_offer(&transport(), &[], 1).is_err());
    }

    #[test]
    fn closed_consumer_keeps_its_mid_but_is_inactive_without_ssrc() {
        let mut cs: Vec<ConsumerDesc> = (0..2)
            .map(|n| ConsumerDesc::from_consumed(&consumed(n), 0).unwrap())
            .collect();
        cs[0].closed = true;
        let sdp = recv_offer(&transport(), &cs, 4).unwrap();
        assert!(
            sdp.contains("a=group:BUNDLE 0 1\r\n"),
            "mids are not reused or dropped"
        );
        assert!(
            !sdp.replace("\r\n", "").contains('\n'),
            "every SDP line ends in CRLF"
        );
        let sections: Vec<&str> = sdp.split("m=audio").skip(1).collect();
        assert!(sections[0].contains("a=inactive") && !sections[0].contains("a=ssrc:"));
        assert!(!sections[0].contains("a=msid:"));
        assert!(sections[1].contains("a=sendonly") && sections[1].contains("a=ssrc:1001 cname:x"));
    }

    /// Reproduction of gpui-native-voice-20261202k: the voice runner's `extraEnv` never reached
    /// the server, so mediasoup listened on 0.0.0.0 without an announced address and advertised
    /// `0.0.0.0` as its only ICE candidate. webrtc-rs sent checks to 0.0.0.0 (delivered locally),
    /// the ICE-lite server answered from 127.0.0.1, the response matched no remote candidate and
    /// ICE sat in Connecting until the 15 s timeout. Such a transport must be refused at once.
    #[test]
    fn unspecified_server_candidate_is_refused_instead_of_stalling_ice() {
        for unroutable in ["0.0.0.0", "::", "0:0:0:0:0:0:0:0"] {
            let mut t = transport();
            t["iceCandidates"][0]["address"] = json!(unroutable);
            let err = send_answer(&t, "0").expect_err(unroutable).to_string();
            assert!(
                err.contains("unroutable") && err.contains("MEDIASOUP_ANNOUNCED_IP"),
                "{err}"
            );
            let c = ConsumerDesc::from_consumed(&consumed(0), 0).unwrap();
            assert!(recv_offer(&t, &[c], 1).is_err(), "{unroutable}");
        }
        // A routable UDP candidate next to an unspecified one is still usable.
        let mut mixed = transport();
        mixed["iceCandidates"] = json!([
            {"foundation": "a", "priority": 1u64, "address": "0.0.0.0", "protocol": "udp", "port": 40003},
            mixed["iceCandidates"][0].clone(),
        ]);
        let answer = send_answer(&mixed, "0").unwrap();
        assert!(!answer.contains(" 0.0.0.0 "), "{answer}");
        assert!(answer.contains(" 127.0.0.1 40001 typ host"), "{answer}");
    }

    fn consumed_vp8(n: u64) -> Value {
        json!({"consumerId": format!("v{n}"), "producerId": format!("pv{n}"), "kind": "video",
            "rtpParameters": {"mid": n.to_string(), "codecs": [{"mimeType": "video/VP8", "payloadType": 101, "clockRate": 90000,
                "parameters": {}, "rtcpFeedback": [{"type": "nack"}, {"type": "nack", "parameter": "pli"}, {"type": "ccm", "parameter": "fir"}]}],
                "encodings": [{"ssrc": 5000 + n}], "rtcp": {"cname": "v"}}})
    }

    #[test]
    fn video_consumers_get_video_sections_with_feedback_next_to_audio() {
        let cs = vec![
            ConsumerDesc::from_consumed(&consumed(0), 0).unwrap(),
            ConsumerDesc::from_consumed(&consumed_vp8(1), 1).unwrap(),
        ];
        assert_eq!(cs[1].media, "video");
        assert_eq!(cs[1].rtpmap, "VP8/90000");
        assert_eq!(cs[0].rtpmap, "opus/48000/2");
        let sdp = recv_offer(&transport(), &cs, 2).unwrap();
        assert!(sdp.contains("a=group:BUNDLE 0 1\r\n"));
        let video = sdp.split("m=video").nth(1).expect("video section");
        assert!(video.starts_with(" 7 UDP/TLS/RTP/SAVPF 101\r\n"));
        for fb in [
            "a=rtcp-fb:101 nack\r\n",
            "a=rtcp-fb:101 nack pli\r\n",
            "a=rtcp-fb:101 ccm fir\r\n",
        ] {
            assert!(video.contains(fb), "{fb}");
        }
        assert!(video.contains("a=rtpmap:101 VP8/90000\r\n") && !video.contains("a=fmtp:101"));
        assert!(video.contains("a=ssrc:5001 cname:v"));
        assert!(
            !sdp.split("m=video").next().unwrap().contains("rtcp-fb"),
            "audio keeps no feedback"
        );
    }

    #[test]
    fn send_answer_covers_audio_and_video_with_mid_extension() {
        let a = send_answer_sections(
            &transport(),
            &[
                SendSection::audio("0"),
                SendSection {
                    mid: "1".into(),
                    video: Some((VP8_PT, Some(4))),
                },
            ],
        )
        .unwrap();
        assert!(a.contains("a=group:BUNDLE 0 1\r\n"));
        let video = a.split("m=video").nth(1).unwrap();
        assert!(video.contains("a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n"));
        assert!(
            video.contains("a=recvonly")
                && video.contains("a=rtcp-fb:96 nack pli\r\n")
                && video.contains("a=rtcp-fb:96 nack\r\n")
        );
        assert!(!a.replace("\r\n", "").contains('\n'));
        assert!(send_answer_sections(&transport(), &[]).is_err());
    }

    #[test]
    fn local_section_reads_ssrc_cname_and_mid_extension() {
        let local = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=ssrc:11 cname:aa\r\n\
m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=extmap:3 urn:ietf:params:rtp-hdrext:sdes:mid\r\na=mid:1\r\na=ssrc:22 cname:bb\r\na=ssrc:22 msid:x y\r\n";
        assert_eq!(
            local_section(local, "1").unwrap(),
            LocalSection {
                ssrc: 22,
                cname: "bb".into(),
                mid_ext: Some(3)
            }
        );
        assert_eq!(local_section(local, "0").unwrap().mid_ext, None);
        assert!(local_section(local, "7").is_err());
        assert_eq!(last_mid(local).as_deref(), Some("1"));
    }
}
