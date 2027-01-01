//! The page CRDT here does what the web's and the server's does (client/js/core/workspace/page-crdt.ts), step by
//! step: three sessions type and take each other's changes in an interleaved order (vectors/page-crdt.json, written
//! by vectors/gen-page-crdt.mjs); after every step the shared text here is written exactly as JavaScript wrote it.

use bridge_net::page_crdt::{
    CrdtOp, apply_op, compact, decode_doc, doc_from_text, encode_doc, ops_to_text, text_of,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct Step {
    kind: String,
    at: usize,
    next: Option<String>,
    ops: Option<Vec<CrdtOp>>,
    state: String,
}

#[derive(Deserialize)]
struct Scenario {
    base: String,
    replicas: Vec<String>,
    steps: Vec<Step>,
    text: String,
    compacted: String,
}

#[derive(Deserialize)]
struct Vectors {
    scenarios: Vec<Scenario>,
}

#[test]
fn every_session_keeps_the_same_shared_text_as_javascript() {
    let vectors: Vectors =
        serde_json::from_str(include_str!("vectors/page-crdt.json")).expect("the vectors read");
    assert!(vectors.scenarios.len() >= 20);
    for (n, scenario) in vectors.scenarios.iter().enumerate() {
        let mut docs: Vec<_> = scenario
            .replicas
            .iter()
            .map(|_| doc_from_text(&scenario.base, "srvr0"))
            .collect();
        let mut inbox: Vec<Vec<Vec<CrdtOp>>> = vec![Vec::new(); docs.len()];
        for (k, step) in scenario.steps.iter().enumerate() {
            let who = step.at;
            match step.kind.as_str() {
                "type" => {
                    let next = step.next.as_deref().unwrap();
                    let ops = ops_to_text(&mut docs[who], &scenario.replicas[who], next);
                    assert_eq!(
                        Some(&ops),
                        step.ops.as_ref(),
                        "scenario {n} step {k}: the same changes for the same edit"
                    );
                    assert_eq!(text_of(&docs[who]), next);
                    for (other, queue) in inbox.iter_mut().enumerate() {
                        if other != who {
                            queue.push(ops.clone());
                        }
                    }
                }
                "take" => {
                    let ops = inbox[who].remove(0);
                    assert_eq!(Some(&ops), step.ops.as_ref(), "scenario {n} step {k}");
                    for op in &ops {
                        apply_op(&mut docs[who], op).unwrap();
                    }
                }
                "drain" => {
                    for ops in std::mem::take(&mut inbox[who]) {
                        for op in &ops {
                            apply_op(&mut docs[who], op).unwrap();
                        }
                    }
                }
                other => panic!("unknown step {other}"),
            }
            assert_eq!(
                encode_doc(&docs[who]),
                step.state,
                "scenario {n} step {k}: the shared text as JavaScript wrote it"
            );
            assert_eq!(decode_doc(&step.state).as_ref(), Some(&docs[who]));
        }
        for doc in &docs {
            assert_eq!(text_of(doc), scenario.text, "scenario {n} converged");
        }
        assert_eq!(encode_doc(&compact(&docs[0])), scenario.compacted);
    }
}
