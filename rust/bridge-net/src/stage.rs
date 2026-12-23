//! Who is at a stage channel (`server/socket/handlers/stage.ts`).

use serde::Deserialize;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagePerson {
    pub user_id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub hand_raised: bool,
    #[serde(default)]
    pub speaking: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct StageRoom {
    #[serde(default)]
    pub speakers: Vec<StagePerson>,
    #[serde(default)]
    pub listeners: Vec<StagePerson>,
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub live: bool,
}

impl StageRoom {
    pub fn person(&mut self, id: &str) -> Option<&mut StagePerson> {
        let mut all = self.speakers.iter_mut().chain(&mut self.listeners);
        all.find(|person| person.user_id == id)
    }

    pub fn speaks(&self, id: &str) -> bool {
        self.speakers.iter().any(|person| person.user_id == id)
    }
}
