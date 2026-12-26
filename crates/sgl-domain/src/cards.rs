//! 卡牌定义。数值与 `shared/cards.mjs` 中的 `coop-demo-v1` 保持一致。

pub const RULESET: &str = "coop-demo-v1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CardKind {
    Attack,
    Guard,
    Heal,
}

#[derive(Clone, Copy, Debug)]
pub struct CardDef {
    pub definition_id: &'static str,
    pub cost: i32,
    pub kind: CardKind,
    pub amount: i32,
    pub copies: usize,
}

pub const CARD_DEFS: [CardDef; 4] = [
    CardDef {
        definition_id: "spark_strike",
        cost: 1,
        kind: CardKind::Attack,
        amount: 6,
        copies: 4,
    },
    CardDef {
        definition_id: "iron_guard",
        cost: 1,
        kind: CardKind::Guard,
        amount: 5,
        copies: 3,
    },
    CardDef {
        definition_id: "field_mend",
        cost: 1,
        kind: CardKind::Heal,
        amount: 4,
        copies: 1,
    },
    CardDef {
        definition_id: "heavy_pulse",
        cost: 2,
        kind: CardKind::Attack,
        amount: 11,
        copies: 1,
    },
];

pub fn definition(definition_id: &str) -> Option<&'static CardDef> {
    CARD_DEFS
        .iter()
        .find(|card| card.definition_id == definition_id)
}
