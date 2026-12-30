//! The order of the messages in a conversation, one for every native client: what the server has by
//! its time, and below it what is still on its way, in the order it was written.

pub trait Entry: PartialEq {
    fn id(&self) -> &str;
    fn created_at(&self) -> f64;
    /// The server has it.
    fn sent(&self) -> bool;
    /// Of a message on its way or refused: what its echo will carry as `clientNonce`.
    fn nonce(&self) -> Option<&str>;
}

/// Puts `row` where it belongs. The one with the same id is replaced, and placed anew when its time
/// is another: an acknowledged message has the time of this device until the server's arrives.
pub fn put<E: Entry>(rows: &mut Vec<E>, row: E) {
    if let Some(at) = rows.iter().position(|r| r.id() == row.id()) {
        let old = rows.remove(at);
        if old.created_at() == row.created_at() && old.sent() == row.sent() {
            rows.insert(at, row);
            return;
        }
    }
    if !row.sent() {
        rows.push(row);
        return;
    }
    let pending = rows.iter().position(|r| !r.sent()).unwrap_or(rows.len());
    let at = rows[..pending].partition_point(|r| r.created_at() <= row.created_at());
    rows.insert(at, row);
}

/// Takes out the row that the message with this `clientNonce` was written as.
pub fn take_echo<E: Entry>(rows: &mut Vec<E>, nonce: &str) -> Option<E> {
    let at = rows
        .iter()
        .position(|r| !r.sent() && r.nonce() == Some(nonce))?;
    Some(rows.remove(at))
}

/// The oldest one the server has: what is older than it is asked for next.
pub fn oldest<E: Entry>(rows: &[E]) -> Option<&E> {
    rows.iter().find(|r| r.sent())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq)]
    struct Row(&'static str, f64, Option<&'static str>);
    impl Entry for Row {
        fn id(&self) -> &str {
            self.0
        }
        fn created_at(&self) -> f64 {
            self.1
        }
        fn sent(&self) -> bool {
            self.2.is_none()
        }
        fn nonce(&self) -> Option<&str> {
            self.2
        }
    }
    fn ids(rows: &[Row]) -> Vec<&str> {
        rows.iter().map(|r| r.0).collect()
    }

    #[test]
    fn what_is_on_its_way_stays_below_what_the_server_has() {
        let mut rows = vec![];
        for row in [
            Row("b", 2.0, None),
            Row("x", 1.0, Some("n1")),
            Row("y", 0.0, Some("n2")),
            Row("c", 3.0, None),
            Row("a", 1.0, None),
        ] {
            put(&mut rows, row);
        }
        assert_eq!(ids(&rows), ["a", "b", "c", "x", "y"]);
        assert_eq!(oldest(&rows).unwrap().0, "a");
        assert_eq!(take_echo(&mut rows, "n1").unwrap().0, "x");
        assert!(take_echo(&mut rows, "n1").is_none());
        put(&mut rows, Row("d", 2.5, None));
        assert_eq!(ids(&rows), ["a", "b", "d", "c", "y"]);
    }

    #[test]
    fn the_same_message_again_is_replaced_and_moves_with_its_time() {
        let mut rows = vec![
            Row("a", 1.0, None),
            Row("b", 9.0, None),
            Row("c", 3.0, None),
        ];
        put(&mut rows, Row("b", 2.0, None));
        assert_eq!(ids(&rows), ["a", "b", "c"]);
        put(&mut rows, Row("b", 2.0, None));
        assert_eq!(ids(&rows), ["a", "b", "c"]);
        assert!(oldest(&[Row("x", 1.0, Some("n"))]).is_none());
    }
}
