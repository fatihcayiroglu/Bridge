//! The panels of stickers and of the soundboard, and choosing files for them.

use std::path::PathBuf;

use gpui::{AnyElement, Context, IntoElement, PathPromptOptions, div, img, prelude::*, px};

use bridge_net::{Sound, SoundView, StickerPack};

use super::view::{GREY, RED, heading, line, panel, row, state_of};
use super::{LOUDNESS, Loudness, Naming, SoundChange, StickerChange};
use crate::i18n::{self, Msg, t};
use crate::press::Press;
use crate::state::{AppState, Command};
use crate::theme;
use crate::ui::{ClientView, now_ms};

const STICKER: f32 = 72.;
const PICTURE: f32 = 64.;

impl ClientView {
    /// Ask for files; nothing happens when none are chosen.
    fn choose_files(
        &self,
        several: bool,
        cx: &Context<Self>,
        run: impl FnOnce(&mut AppState, Vec<PathBuf>) -> Vec<Command> + 'static,
    ) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: several,
            prompt: None,
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = paths.await
                && !paths.is_empty()
            {
                let _ = this.update(cx, |v, cx| {
                    v.act(|s| run(s, paths), cx);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn name_asset(&mut self, naming: Option<Naming>, cx: &mut Context<Self>) {
        self.state.name_asset(naming);
        self.fill_now(cx);
    }

    pub(crate) fn cancel_asset(&mut self, cx: &mut Context<Self>) {
        self.name_asset(None, cx);
    }

    /// The name in the field: for something there already, or a new pack, whose files come next.
    pub(crate) fn submit_asset(&mut self, cx: &mut Context<Self>) {
        let text = self.asset_name.read(cx).text().to_string();
        if self.state.social.assets.naming != Some(Naming::Pack) {
            self.act(|s| s.save_asset_name(&text), cx);
        } else if let Some(name) = self.state.pack_name(&text) {
            self.choose_files(true, cx, |s, files| s.create_pack(name, files));
        }
        cx.notify();
    }

    /// Deleting, asked about once.
    fn delete_asset(
        &self,
        id: &str,
        name: &str,
        cx: &Context<Self>,
        run: impl Fn(&mut AppState) -> Vec<Command> + 'static,
    ) -> gpui::Div {
        let asking = self.state.social.assets.asking.as_deref() == Some(id);
        let ask = |id: Option<String>| {
            move |v: &mut Self, cx: &mut Context<Self>| {
                v.state.ask_asset(id.as_deref());
                cx.notify();
            }
        };
        if !asking {
            let about = format!("{name}…");
            let run = ask(Some(id.into()));
            return row().child(self.small(
                format!("asset-delete-{id}"),
                Msg::Delete,
                &about,
                cx,
                run,
            ));
        }
        row()
            .child(line(format!("{}: {name}?", t(Msg::Delete)), RED))
            .child(self.small(
                format!("asset-yes-{id}"),
                Msg::Delete,
                name,
                cx,
                move |v, cx| v.act(&run, cx),
            ))
            .child(self.small(
                format!("asset-no-{id}"),
                Msg::ModerationCancel,
                "",
                cx,
                ask(None),
            ))
    }

    pub(crate) fn stickers_panel(&self, cx: &Context<Self>) -> AnyElement {
        let assets = &self.state.social.assets;
        let packs = assets.packs.items.as_deref().unwrap_or_default();
        let manage = self.state.may_manage_assets();
        let form = crate::forms::asset(i18n::locale(), &self.state);
        let new = manage && form.is_none();
        let nowhere = self.state.sticker_channel().is_none() && !packs.is_empty();
        panel("stickers-panel")
            .children(new.then(|| {
                let new = self.small("pack-new".into(), Msg::StickerPackNew, "", cx, |v, cx| {
                    v.name_asset(Some(Naming::Pack), cx)
                });
                row().child(new)
            }))
            .children(form.map(|form| self.form_card(&form, None, cx)))
            .children(state_of(
                &assets.packs,
                packs.is_empty(),
                Msg::StickersLoadFailed,
                Msg::StickersNone,
            ))
            .children(nowhere.then(|| line(t(Msg::StickersOnlyChannels), GREY)))
            .children(packs.iter().map(|pack| self.sticker_pack(pack, manage, cx)))
            .into_any_element()
    }

    fn sticker_pack(&self, pack: &StickerPack, manage: bool, cx: &Context<Self>) -> gpui::Div {
        let stickers = pack.stickers.iter().map(|sticker| {
            let picture = self.images.get(&sticker.url);
            let look = div()
                .p_1()
                .rounded(px(4.))
                .bg(theme::rgb(theme::GROUND))
                .child(match picture {
                    Some(picture) => img(picture)
                        .max_w(px(STICKER))
                        .max_h(px(STICKER))
                        .into_any_element(),
                    None => sticker.name.clone().into_any_element(),
                });
            let name = i18n::tf(Msg::StickerNamed, &[("name", &sticker.name)]);
            let press = Press::new(format!("sticker-{}", sticker.id), name);
            let (of, id) = (pack.id.clone(), sticker.id.clone());
            let send = self.press(look, press, cx, move |v, _, cx| {
                v.act(|s| s.send_sticker(&of, &id), cx)
            });
            let naming = Naming::Sticker {
                pack: pack.id.clone(),
                sticker: sticker.id.clone(),
            };
            div()
                .flex()
                .flex_col()
                .child(send)
                .children(manage.then(|| {
                    let key = format!("sticker-name-{}", sticker.id);
                    self.small(key, Msg::AssetRename, &sticker.name, cx, move |v, cx| {
                        v.name_asset(Some(naming.clone()), cx)
                    })
                }))
        });
        let id = pack.id.clone();
        div()
            .child(heading(pack.name.clone()))
            .child(row().children(stickers))
            .children(manage.then(|| {
                self.delete_asset(&pack.id, &pack.name, cx, move |s| {
                    s.change_stickers(StickerChange::Delete(id.clone()))
                })
                .pt_1()
            }))
    }

    pub(crate) fn sounds_panel(&self, cx: &Context<Self>) -> AnyElement {
        let assets = &self.state.social.assets;
        let sounds = self.state.sounds_found();
        let manage = self.state.may_manage_assets();
        let form = crate::forms::asset(i18n::locale(), &self.state);
        let views = [
            (SoundView::All, Msg::SoundsAll),
            (SoundView::Favorites, Msg::SoundsFavorites),
            (SoundView::Recent, Msg::SoundsRecent),
            (SoundView::Frequent, Msg::SoundsFrequent),
            (SoundView::Server, Msg::SoundsServer),
            (SoundView::Global, Msg::LayoutBridge),
        ];
        let views = views.map(|(view, label)| {
            let key = format!("sounds-{view:?}");
            let on = assets.view == view;
            self.chip(key, t(label), on, cx, move |v, cx| {
                v.act(|s| s.show_sounds(view), cx)
            })
        });
        let loudness = LOUDNESS.map(|percent| {
            let on = self.state.sound_loudness == Loudness(percent);
            let key = format!("sound-loudness-{percent}");
            let label = i18n::percent(percent, 0);
            self.chip_about(key, &label, t(Msg::SoundLoudness), on, cx, move |v, cx| {
                v.state.choose_loudness(Loudness(percent));
                cx.notify();
            })
        });
        let players = assets.players.iter().map(|(id, (name, heard))| {
            let id = id.clone();
            self.chip(format!("sound-of-{id}"), name, *heard, cx, move |v, cx| {
                v.state.toggle_sound_player(&id);
                cx.notify();
            })
        });
        let alone = self.state.sound_channel().is_none();
        panel("sounds-panel")
            .children((manage && form.is_none()).then(|| {
                let add = self.small("sound-new".into(), Msg::SoundNew, "", cx, |v, cx| {
                    v.choose_files(false, cx, |s, mut files| {
                        s.change_sounds(SoundChange::Create(files.remove(0)))
                    })
                });
                div()
                    .child(row().child(add))
                    .child(line(t(Msg::SoundNewHint), GREY))
            }))
            .children(form.map(|form| self.form_card(&form, None, cx)))
            .children(alone.then(|| line(t(Msg::SoundPreview), GREY)))
            .child(self.apart(crate::forms::Field::SoundSearch))
            .child(row().children(views))
            .children(state_of(
                &assets.sounds,
                sounds.is_empty(),
                Msg::SoundsLoadFailed,
                match assets.search.is_empty() {
                    true => Msg::SoundsNone,
                    false => Msg::SoundsNotFound,
                },
            ))
            .children(sounds.iter().map(|sound| self.sound_row(sound, manage, cx)))
            .child(heading(t(Msg::SoundLoudness)))
            .child(row().children(loudness))
            .children((!assets.players.is_empty()).then(|| {
                div()
                    .child(heading(t(Msg::SoundPlayers)))
                    .child(row().children(players))
            }))
            .into_any_element()
    }

    fn sound_row(&self, sound: &Sound, manage: bool, cx: &Context<Self>) -> gpui::Div {
        let (id, name) = (&sound.id, sound.name.as_str());
        let locked = sound.locked && self.state.sound_channel().is_some();
        let sign = if locked { "🔒" } else { "▶" };
        let look = div()
            .px_2()
            .rounded(px(4.))
            .bg(theme::rgb(theme::BUTTON))
            .when(locked, |d| d.text_color(theme::rgb(GREY)))
            .child(format!("{sign} {} {name}", sound.emoji));
        let press = Press::new(
            format!("sound-{id}"),
            format!("{}: {name}", t(Msg::SoundPlay)),
        )
        .cannot(locked.then(|| t(Msg::SoundLocked).to_string()));
        let play = {
            let id = id.clone();
            self.press(look, press, cx, move |v, _, cx| {
                v.act(|s| s.play_sound(&id, now_ms() as i64), cx);
                cx.notify();
            })
        };
        let favorite = {
            let (id, on) = (id.clone(), !sound.favorite);
            let look = div().px_1().child(if sound.favorite { "★" } else { "☆" });
            let label = format!("{}: {name}", t(Msg::SoundFavorite));
            let press = Press::new(format!("sound-star-{id}"), label).on(sound.favorite);
            self.press(look, press, cx, move |v, _, cx| {
                let id = id.clone();
                v.act(|s| s.change_sounds(SoundChange::Favorite { id, on }), cx)
            })
        };
        let line = row().child(play).child(favorite);
        if !manage || sound.built_in() {
            return line;
        }
        let naming = Naming::Sound(id.clone());
        let gone = id.clone();
        line.child(self.small(
            format!("sound-name-{id}"),
            Msg::AssetRename,
            name,
            cx,
            move |v, cx| v.name_asset(Some(naming.clone()), cx),
        ))
        .child(self.delete_asset(id, name, cx, move |s| {
            s.change_sounds(SoundChange::Delete(gone.clone()))
        }))
    }

    /// The picture of this person or the open server, choosing another one, and taking it away.
    pub(super) fn picture_part(
        &self,
        key: &str,
        about: &str,
        url: Option<&String>,
        cx: &Context<Self>,
        change: fn(&mut AppState, Option<PathBuf>) -> Vec<Command>,
    ) -> gpui::Div {
        let picture = url.and_then(|url| self.images.get(url));
        let choose = self.small(
            format!("{key}-picture"),
            Msg::PictureChange,
            about,
            cx,
            move |v, cx| {
                v.choose_files(false, cx, move |s, mut files| {
                    change(s, Some(files.remove(0)))
                })
            },
        );
        let remove = url.map(|_| {
            self.small(
                format!("{key}-picture-remove"),
                Msg::PictureRemove,
                about,
                cx,
                move |v, cx| v.act(|s| change(s, None), cx),
            )
        });
        row()
            .children(
                (key != "own")
                    .then_some(picture)
                    .flatten()
                    .map(|p| img(p).max_w(px(PICTURE)).max_h(px(PICTURE))),
            )
            .child(choose)
            .children(remove)
    }
}
