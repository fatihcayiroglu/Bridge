//! Tower Chaos stability rule — port of `landBlock` in `games/tower.ts`.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Block {
    pub x: f64,
    pub w: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Landing {
    Ok,
    Miss,
    Collapse,
}

impl Landing {
    pub fn as_str(self) -> &'static str {
        match self {
            Landing::Ok => "ok",
            Landing::Miss => "miss",
            Landing::Collapse => "collapse",
        }
    }
}

/// `Miss` if the block does not rest on the top, `Collapse` if the stack topples.
/// `stack` must be non-empty (it always holds the base).
pub fn land_block(stack: &[Block], block: Block) -> Landing {
    let Some(top) = stack.last() else {
        return Landing::Miss;
    };
    let overlap = (top.x + top.w / 2.0).min(block.x + block.w / 2.0)
        - (top.x - top.w / 2.0).max(block.x - block.w / 2.0);
    if overlap <= 0.05 {
        return Landing::Miss;
    }
    let mut all = stack.to_vec();
    all.push(block);
    for k in (1..all.len()).rev() {
        let (mut mass, mut moment) = (0.0, 0.0);
        for b in &all[k..] {
            mass += b.w;
            moment += b.w * b.x;
        }
        let com = moment / mass;
        let support = all[k - 1];
        if com < support.x - support.w / 2.0 || com > support.x + support.w / 2.0 {
            return Landing::Collapse;
        }
    }
    Landing::Ok
}
