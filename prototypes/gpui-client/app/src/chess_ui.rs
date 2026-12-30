use crate::i18n::{self, Locale, Msg};
use crate::state::{AppState, ChessPromotion, ChessUi, Command};
use crate::ui::modules::Module;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    Start,
    Join,
    PromoteQueen,
    PromoteRook,
    PromoteBishop,
    PromoteKnight,
    CancelPromotion,
    Resign,
    OfferDraw,
    AcceptDraw,
}

impl Control {
    pub(crate) const ALL: [Self; 10] = [
        Self::Start,
        Self::Join,
        Self::PromoteQueen,
        Self::PromoteRook,
        Self::PromoteBishop,
        Self::PromoteKnight,
        Self::CancelPromotion,
        Self::Resign,
        Self::OfferDraw,
        Self::AcceptDraw,
    ];

    pub(crate) fn label(self) -> Msg {
        match self {
            Self::Start => Msg::ChessStart,
            Self::Join => Msg::ChessJoin,
            Self::PromoteQueen => Msg::ChessPromotionQueen,
            Self::PromoteRook => Msg::ChessPromotionRook,
            Self::PromoteBishop => Msg::ChessPromotionBishop,
            Self::PromoteKnight => Msg::ChessPromotionKnight,
            Self::CancelPromotion => Msg::ChessPromotionCancel,
            Self::Resign => Msg::ChessResign,
            Self::OfferDraw => Msg::ChessDrawOffer,
            Self::AcceptDraw => Msg::ChessDrawAccept,
        }
    }

    pub(crate) fn visible(self, state: &AppState) -> bool {
        if !state.in_voice_room() {
            return false;
        }
        let chess = state.chess.as_ref();
        // One that has begun is played to its end.
        if matches!(self, Self::Start | Self::Join) && !state.part_on(Module::Play) {
            return false;
        }
        match self {
            Self::Start => state.voice_activity.is_none() && chess.is_none(),
            Self::Join => {
                state
                    .voice_activity
                    .as_ref()
                    .is_some_and(|a| a.activity_id == "chess")
                    && chess.is_none_or(|chess| chess.game.is_none())
            }
            Self::PromoteQueen
            | Self::PromoteRook
            | Self::PromoteBishop
            | Self::PromoteKnight
            | Self::CancelPromotion => chess.is_some_and(|chess| chess.pending_promotion.is_some()),
            _ => {
                let Some(chess) = chess.filter(|chess| {
                    chess.color.is_some()
                        && chess.pending_promotion.is_none()
                        && chess.game.as_ref().is_some_and(|game| !game.game_over)
                }) else {
                    return false;
                };
                match self {
                    Self::OfferDraw => chess.draw_offered_by.is_none(),
                    Self::AcceptDraw => chess
                        .draw_offered_by
                        .as_ref()
                        .is_some_and(|by| state.me.as_ref().is_some_and(|me| me.id != *by)),
                    _ => true,
                }
            }
        }
    }

    pub(crate) fn activate(self, state: &mut AppState) -> Vec<Command> {
        if !self.visible(state) {
            return vec![];
        }
        match self {
            Self::Start => state.start_chess(),
            Self::Join => state.join_chess(),
            Self::PromoteQueen => state.choose_chess_promotion(ChessPromotion::Queen),
            Self::PromoteRook => state.choose_chess_promotion(ChessPromotion::Rook),
            Self::PromoteBishop => state.choose_chess_promotion(ChessPromotion::Bishop),
            Self::PromoteKnight => state.choose_chess_promotion(ChessPromotion::Knight),
            Self::CancelPromotion => {
                state.cancel_chess_promotion();
                vec![]
            }
            Self::Resign => state.resign_chess(),
            Self::OfferDraw => state.offer_chess_draw(),
            Self::AcceptDraw => state.accept_chess_draw(),
        }
    }
}

pub(crate) fn status(locale: Locale, chess: &ChessUi) -> String {
    let text = |msg| i18n::text(locale, msg);
    let Some(game) = chess.game.as_ref() else {
        return text(Msg::ChessWaiting).into();
    };
    if game.game_over {
        return text(match game.result.as_deref() {
            Some("w") => Msg::ChessWhiteWins,
            Some("b") => Msg::ChessBlackWins,
            Some("draw") => Msg::ChessDraw,
            _ => Msg::ChessOver,
        })
        .into();
    }
    let turn = match chess.color.as_deref() {
        Some(color) if color == game.turn.as_str() => Msg::ChessYourTurn,
        _ if game.turn == "w" => Msg::ChessTurnWhite,
        _ => Msg::ChessTurnBlack,
    };
    let seat = match chess.color.as_deref() {
        Some("w") => Msg::ChessSeatWhite,
        Some("b") => Msg::ChessSeatBlack,
        _ => Msg::ChessSpectator,
    };
    let mut parts = vec![text(turn), text(seat)];
    if game.in_check {
        parts.push(text(Msg::ChessCheck));
    }
    if chess.draw_offered_by.is_some() {
        parts.push(text(Msg::ChessDrawPending));
    }
    parts.join(" · ")
}

/// The arbiter and retained Electron protocol supply Turkish reasons on the wire.
/// Only known reasons are presented to the user; future codes fall back to a local message.
pub(crate) fn notice(locale: Locale, reason: &str) -> &'static str {
    i18n::text(
        locale,
        match reason {
            "Rakip bekleniyor." => Msg::ChessOpponentWaiting,
            "Sıra sende değil." => Msg::ChessWrongTurn,
            "Geçersiz terfi taşı." => Msg::ChessInvalidPromotion,
            "Geçersiz kare." => Msg::ChessInvalidSquare,
            "Yasadışı hamle." => Msg::ChessIllegalMove,
            "Oyun mevcut değil veya bitti." | "Aktivite oturumu bulunamadı." => {
                Msg::ChessUnavailable
            }
            "Şah mat" => Msg::ChessCheckmate,
            "Pat" => Msg::ChessStalemate,
            "50 hamle" => Msg::ChessFiftyMoves,
            "Beyaz teslim oldu." => Msg::ChessWhiteResigned,
            "Siyah teslim oldu." => Msg::ChessBlackResigned,
            "Anlaşmalı beraberlik." => Msg::ChessDrawAgreed,
            _ => Msg::ChessRequestFailed,
        },
    )
}

pub(crate) fn square_label(locale: Locale, index: usize, piece: Option<&str>) -> String {
    let square = crate::state::algebraic((index / 8, index % 8));
    let Some(piece) = piece else {
        return format!("{square}, {}", i18n::text(locale, Msg::ChessEmpty));
    };
    let kind = match piece.as_bytes().get(1) {
        Some(b'K') => Msg::ChessKing,
        Some(b'Q') => Msg::ChessPromotionQueen,
        Some(b'R') => Msg::ChessPromotionRook,
        Some(b'B') => Msg::ChessPromotionBishop,
        Some(b'N') => Msg::ChessPromotionKnight,
        _ => Msg::ChessPawn,
    };
    let color = if piece.starts_with('w') {
        Msg::ChessSquareWhite
    } else {
        Msg::ChessSquareBlack
    };
    i18n::textf(
        locale,
        color,
        &[("square", &square), ("piece", i18n::text(locale, kind))],
    )
}

pub(crate) fn square_actionable(chess: &ChessUi, index: usize) -> bool {
    let Some(game) = chess.game.as_ref().filter(|game| !game.game_over) else {
        return false;
    };
    chess.pending_promotion.is_none()
        && chess.color.as_deref() == Some(game.turn.as_str())
        && (chess.selected.is_some()
            || game.board[index]
                .as_deref()
                .is_some_and(|piece| piece.starts_with(game.turn.as_str())))
}

pub(crate) fn adjacent_square(index: usize, key: &str) -> Option<usize> {
    let (row, col) = (index / 8, index % 8);
    Some(match key {
        "up" => row.saturating_sub(1) * 8 + col,
        "down" => (row + 1).min(7) * 8 + col,
        "left" => row * 8 + col.saturating_sub(1),
        "right" => row * 8 + (col + 1).min(7),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chess_status_and_square_labels_use_the_selected_locale() {
        let mut board = vec![vec![None::<&str>; 8]; 8];
        board[1][4] = Some("bP");
        let game = crate::state::ChessState::from_json(&serde_json::json!({
            "board": board, "turn": "b", "whiteUserId": "host", "blackUserId": "guest",
            "inCheck": true
        }))
        .unwrap();
        let chess = ChessUi {
            channel_id: "voice".into(),
            session_id: "game".into(),
            color: Some("b".into()),
            game: Some(game),
            selected: None,
            pending_promotion: None,
            notice: None,
            draw_offered_by: None,
        };
        for locale in Locale::ALL {
            let label = square_label(locale, 12, Some("bP"));
            assert!(
                label.contains("e7") && label.contains(i18n::text(locale, Msg::ChessPawn)),
                "{locale:?}"
            );
            assert!(!label.contains('{'), "{locale:?}");
            let status = status(locale, &chess);
            for part in [Msg::ChessYourTurn, Msg::ChessSeatBlack, Msg::ChessCheck] {
                assert!(
                    status.contains(i18n::text(locale, part)),
                    "{locale:?}: {status}"
                );
            }
            assert_eq!(
                notice(locale, "Yasadışı hamle."),
                i18n::text(locale, Msg::ChessIllegalMove)
            );
            assert_eq!(
                notice(locale, "unexpected"),
                i18n::text(locale, Msg::ChessRequestFailed)
            );
        }
        assert_eq!(square_label(Locale::En, 12, Some("bP")), "e7, black Pawn");
        assert_ne!(
            square_label(Locale::Ja, 12, Some("bP")),
            square_label(Locale::En, 12, Some("bP"))
        );
    }

    #[test]
    fn chess_arrow_navigation_stops_at_ranks_and_files() {
        assert_eq!(adjacent_square(0, "up"), Some(0));
        assert_eq!(adjacent_square(32, "left"), Some(32));
        assert_eq!(adjacent_square(39, "right"), Some(39));
        assert_eq!(adjacent_square(63, "down"), Some(63));
        assert_eq!(adjacent_square(52, "up"), Some(44));
        assert_eq!(adjacent_square(52, "right"), Some(53));
        assert_eq!(adjacent_square(52, "enter"), None);
    }
}
