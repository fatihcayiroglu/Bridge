//! The panel of the marketplace.

use bridge_net::{InstalledPackage, Package, Publisher};
use gpui::{AnyElement, Context, IntoElement, div, prelude::*, px};

use super::packages::{Examined, Integrity, Preview, REPORT_REASONS, obstacles, permission};
use super::view::{GREEN, GREY, RED, YELLOW, heading, line, panel, row, state_of};
use super::{PackageChange, PackageView, PackageWriting};
use crate::i18n::{self, Msg, t, tf};
use crate::kit;
use crate::press::Press;
use crate::theme;
use crate::ui::ClientView;

/// A category this version does not know is shown as the server writes it.
fn category(name: &str) -> String {
    let known = match name {
        "dark" => Msg::MktCatDark,
        "light" => Msg::MktCatLight,
        "contrast" => Msg::MktCatContrast,
        "colorful" => Msg::MktCatColorful,
        "minimal" => Msg::MktCatMinimal,
        "other" => Msg::MktCatOther,
        "moderation" => Msg::MktCatModeration,
        "welcome" => Msg::MktCatWelcome,
        "fun" => Msg::MktCatFun,
        "tools" => Msg::MktCatTools,
        "integration" => Msg::MktCatIntegration,
        "action" => Msg::MktCatAction,
        "adventure" => Msg::MktCatAdventure,
        "board" => Msg::MktCatBoard,
        "cards" => Msg::MktCatCards,
        "puzzle" => Msg::MktCatPuzzle,
        "racing" => Msg::MktCatRacing,
        "role" => Msg::MktCatRole,
        "simulation" => Msg::MktCatSimulation,
        "sports" => Msg::MktCatSports,
        "strategy" => Msg::MktCatStrategy,
        "community" => Msg::MktCatCommunity,
        "gaming" => Msg::MktCatGaming,
        "education" => Msg::MktCatEducation,
        "work" => Msg::MktCatWork,
        "creative" => Msg::MktCatCreative,
        "technology" => Msg::MktCatTechnology,
        other => return other.into(),
    };
    t(known).into()
}

/// Who made it, and whether that is known.
fn made_by(publisher: &Publisher) -> gpui::Div {
    let by = tf(Msg::MktBy, &[("name", &publisher.name)]);
    let (who, paint) = match &publisher.domain {
        Some(domain) if publisher.verified => (tf(Msg::MktVerified, &[("domain", domain)]), GREY),
        _ => (t(Msg::MktNotVerified).into(), YELLOW),
    };
    div().child(line(by, GREY)).child(line(who, paint))
}

/// The theme as it would be worn: colours that hide words are left out here as they are there.
fn preview(shown: &Preview) -> gpui::Div {
    let look = match shown {
        Preview::Theme(look) => look,
        Preview::Template(icon, channels, all) => {
            let names = channels.iter().map(|(name, voice)| {
                let sign = if *voice { "🔊" } else { "#" };
                kit::quiet(format!("{sign} {name}"))
            });
            let count = all.saturating_sub(channels.len());
            let more = (count > 0).then(|| {
                let count = count.to_string();
                kit::quiet(tf(Msg::MktMoreChannels, &[("count", &count)]))
            });
            return kit::card()
                .children((!icon.is_empty()).then(|| div().child(icon.clone())))
                .children(names)
                .children(more);
        }
    };
    let (palette, _) = theme::mix(theme::of(look.theme), look.tint, &look.mixed);
    let color = |paint| gpui::rgb(palette.get(paint));
    let bar = |paint, wide: f32| div().h(px(6.)).w(px(wide)).rounded(px(3.)).bg(color(paint));
    let side = div().flex().flex_col().gap_2().w(px(84.)).p_2();
    let side = side.bg(color(theme::PANEL)).children([
        bar(theme::CHOSEN, 64.),
        bar(theme::MUTED, 48.),
        bar(theme::MUTED, 56.),
    ]);
    let page = div().flex_1().flex().flex_col().gap_2().p_2();
    let page = page.bg(color(theme::GROUND)).children([
        bar(theme::STRONG, 60.),
        bar(theme::TEXT, 130.),
        bar(theme::MUTED, 96.),
        bar(theme::CHOSEN_EDGE, 40.),
    ]);
    div()
        .flex()
        .max_w(px(320.))
        .rounded(kit::corner(kit::SMALL))
        .overflow_hidden()
        .border_1()
        .border_color(color(theme::EDGE))
        .child(div().w(px(18.)).bg(color(theme::ASIDE)))
        .child(side)
        .child(page)
}

impl ClientView {
    pub(crate) fn submit_package_search(&mut self, cx: &mut Context<Self>) {
        let words = self.package_fields[0].read(cx).text().to_string();
        self.act(|s| s.search_packages(&words), cx);
        self.fill_now(cx);
    }

    pub(crate) fn submit_package(&mut self, cx: &mut Context<Self>) {
        let text = self.package_fields[1].read(cx).text().to_string();
        self.act(|s| s.submit_package(&text), cx);
        cx.notify();
    }

    pub(crate) fn write_package(
        &mut self,
        writing: Option<PackageWriting>,
        cx: &mut Context<Self>,
    ) {
        self.state.write_package(writing);
        self.fill_now(cx);
    }

    fn package_button(
        &self,
        key: String,
        label: Msg,
        name: &str,
        change: PackageChange,
        cx: &Context<Self>,
    ) -> AnyElement {
        self.small(key, label, name, cx, move |v, cx| {
            v.act(|s| s.change_packages(change.clone()), cx);
            cx.notify();
        })
    }

    fn no_package(&self, cx: &Context<Self>) -> AnyElement {
        let key = "package-no".to_string();
        self.small(key, Msg::ModerationCancel, "", cx, |v, cx| {
            v.state.social.packages.asking = None;
            cx.notify();
        })
    }

    pub(crate) fn packages_panel(&self, cx: &Context<Self>) -> AnyElement {
        let packages = &self.state.social.packages;
        let views = PackageView::ALL.map(|(view, key, label)| {
            let on = packages.view == view;
            self.chip(format!("packages-{key}"), t(label), on, cx, move |v, cx| {
                v.act(|s| s.view_packages(view), cx);
                v.fill_now(cx);
            })
        });
        let form = crate::forms::package(i18n::locale(), &self.state);
        let form = form.map(|form| self.form_view(&form, cx));
        // Said in the form while something is written.
        let refused = packages
            .refused
            .clone()
            .filter(|_| packages.writing.is_none());
        let mut view = panel("packages-panel")
            .child(row().children(views))
            .children(refused.map(|why| line(why, RED)));
        if packages.open.is_some() {
            return view
                .child(self.package_open(cx))
                .children(self.report_reasons(cx))
                .children(form)
                .into_any_element();
        }
        view = view.children(form).child(self.package_categories(cx));
        let shelf = packages.list.items.as_ref();
        let installed = packages.view == PackageView::Installed;
        let empty = shelf.is_some_and(|shelf| match installed {
            true => shelf.installs.is_empty(),
            false => shelf.page.packages.is_empty() && !packages.list.loading,
        });
        let waits = packages.list.loading
            && shelf.is_some_and(|shelf| !installed && shelf.page.packages.is_empty());
        view = view
            .children(state_of(
                &packages.list,
                empty,
                Msg::MktFailed,
                Msg::MktNone,
            ))
            .children(waits.then(|| line(t(Msg::Loading), GREY)));
        let Some(shelf) = shelf else {
            return view.into_any_element();
        };
        if installed {
            let all = shelf.installs.iter();
            return view
                .children(all.map(|one| self.installed(one, cx)))
                .into_any_element();
        }
        let shown = shelf.page.packages.len();
        let more = (shown > 0 && shown < shelf.page.total).then(|| {
            let counts = [shown, shelf.page.total].map(|n| n.to_string());
            let counts = [("shown", counts[0].as_str()), ("total", counts[1].as_str())];
            let label = tf(Msg::MktMore, &counts);
            let look = kit::button(label.clone(), kit::Look::Soft);
            self.press(look, Press::new("packages-more", label), cx, |v, _, cx| {
                v.act(|s| s.more_packages(), cx);
                cx.notify();
            })
        });
        view.children(shelf.page.packages.iter().map(|one| self.listed(one, cx)))
            .children(more)
            .into_any_element()
    }

    fn package_categories(&self, cx: &Context<Self>) -> gpui::Div {
        let packages = &self.state.social.packages;
        let known = packages.categories();
        let all = (!known.is_empty()).then(String::new);
        let chips = all.into_iter().chain(known.iter().cloned()).map(|name| {
            let label = match name.as_str() {
                "" => t(Msg::MktAllCategories).to_string(),
                name => category(name),
            };
            let on = packages.query.category == name;
            let key = format!("package-category-{name}");
            self.chip(key, &label, on, cx, move |v, cx| {
                v.act(|s| s.choose_package_category(&name), cx);
                v.fill_now(cx);
            })
        });
        row().children(chips)
    }

    fn look_at(&self, id: &str, name: &str, cx: &Context<Self>) -> AnyElement {
        let id = id.to_string();
        let key = format!("package-{id}");
        self.small(key, Msg::MktDetails, name, cx, move |v, cx| {
            v.act(|s| s.show_package(Some(&id)), cx);
            v.fill_now(cx);
        })
    }

    fn listed(&self, one: &Package, cx: &Context<Self>) -> gpui::Div {
        let here = self.state.installed_package(one);
        let count = one.installs.to_string();
        let mut about = vec![
            one.version.clone(),
            category(&one.category),
            tf(Msg::MktUses, &[("count", &count)]),
        ];
        about.extend(here.map(|_| t(Msg::MktMine).to_string()));
        kit::card()
            .child(kit::strong(one.name.clone()))
            .child(div().child(one.summary.clone()))
            .child(made_by(&one.publisher))
            .child(line(about.join(" · "), GREY))
            .child(row().child(self.look_at(&one.id, &one.name, cx)))
    }

    fn installed(&self, one: &InstalledPackage, cx: &Context<Self>) -> gpui::Div {
        let blocked = one.blocked.as_ref();
        let stopped = blocked.map(|why| line(tf(Msg::MktBlocked, &[("reason", why)]), RED));
        let update = one.update.as_ref();
        let update = update.map(|to| line(tf(Msg::MktUpdate, &[("version", to)]), GREY));
        let wear = (one.kind == "theme" && blocked.is_none()).then(|| {
            let key = format!("package-wear-{}", one.id);
            let change = PackageChange::Wear(one.clone());
            self.package_button(key, Msg::MktWear, &one.name, change, cx)
        });
        kit::card()
            .child(kit::strong(format!("{} {}", one.name, one.version)))
            .children(stopped)
            .children(update)
            .child(
                row()
                    .children(wear)
                    .child(self.look_at(&one.package_id, &one.name, cx))
                    .child(self.remove_button(one, cx)),
            )
    }

    fn remove_button(&self, one: &InstalledPackage, cx: &Context<Self>) -> gpui::Div {
        let change = PackageChange::Remove(one.clone());
        let asks = self.state.social.packages.asking.as_ref() == Some(&change);
        let key = format!("package-remove-{}", one.id);
        let question = format!("{}: {}?", t(Msg::MktRemove), one.name);
        row()
            .children(asks.then(|| line(question, RED)))
            .child(self.package_button(key, Msg::MktRemove, &one.name, change, cx))
            .children(asks.then(|| self.no_package(cx)))
    }

    fn package_open(&self, cx: &Context<Self>) -> gpui::Div {
        let packages = &self.state.social.packages;
        let back = self.small("package-back".into(), Msg::MktBack, "", cx, |v, cx| {
            v.act(|s| s.show_package(None), cx);
            v.fill_now(cx);
        });
        let view = div().flex().flex_col().gap_2().child(row().child(back));
        let Some(seen) = packages.examined() else {
            let state = state_of(&packages.detail, false, Msg::MktFailed, Msg::MktNone);
            return view.children(state);
        };
        let one = &seen.one;
        let package = &one.package;
        let description = one.description.as_ref().filter(|text| !text.is_empty());
        let changes = one.changelog.as_ref().filter(|text| !text.is_empty());
        let about = [
            &package.version,
            &category(&package.category),
            &package.license,
        ];
        let about = about.map(String::as_str).join(" · ");
        view.child(kit::title(package.name.clone()))
            .child(div().child(package.summary.clone()))
            .child(line(about, GREY))
            .children(seen.preview.as_ref().map(|_| heading(t(Msg::MktPreview))))
            .children(seen.preview.as_ref().map(preview))
            .children(description.map(|text| div().child(text.clone())))
            .children(changes.map(|text| line(text.clone(), GREY)))
            .children(self.trust(seen))
            .child(self.package_actions(seen, cx))
    }

    /// Who made it, whether it is whole, whether it runs here and what it asks for are four
    /// questions: a good answer to one says nothing about the others.
    fn trust(&self, seen: &Examined) -> Vec<gpui::Div> {
        let package = &seen.one.package;
        let (whole, paint) = match seen.integrity {
            Integrity::Whole => (Msg::MktIntegrityOk, GREEN),
            Integrity::Changed => (Msg::MktErrSignature, RED),
            Integrity::Unknown => (Msg::MktIntegrityUnknown, YELLOW),
        };
        let runs = match obstacles(package) {
            Some(why) => line(why, RED),
            None => line(t(Msg::MktCompatOk), GREEN),
        };
        let mut all = vec![
            heading(t(Msg::MktPublisher)),
            made_by(&package.publisher),
            heading(t(Msg::MktIntegrity)),
            line(t(whole), paint),
            heading(t(Msg::MktCompat)),
            runs,
        ];
        all.extend(self.wishes(package));
        if seen.one.state == "revoked" {
            all.extend(seen.halted().map(|why| line(why, RED)));
        }
        all
    }

    /// What it asks to be allowed. Shown before anybody can agree to it.
    fn wishes(&self, package: &Package) -> Vec<gpui::Div> {
        if package.permissions.is_empty() {
            let nothing = line(t(Msg::MktWantsNothing), GREY);
            return vec![heading(t(Msg::MktWants)), nothing];
        }
        let all = package.permissions.iter();
        let all = all.map(|name| div().child(format!("• {}", permission(name))));
        [heading(t(Msg::MktWants))].into_iter().chain(all).collect()
    }

    fn package_actions(&self, seen: &Examined, cx: &Context<Self>) -> gpui::Div {
        let packages = &self.state.social.packages;
        let package = &seen.one.package;
        let halted = seen.halted();
        let name = package.name.as_str();
        let here = self.state.installed_package(package);
        let report = self.small(
            "package-report".into(),
            Msg::MktReport,
            name,
            cx,
            |v, cx| v.write_package(Some(PackageWriting::Report(0)), cx),
        );
        if package.kind == "template" {
            let label = t(Msg::MktUseTemplate);
            let press = Press::new("package-use", format!("{label}: {name}")).cannot(halted);
            let look = kit::button(label, kit::Look::Primary);
            let make = self.press(look, press, cx, |v, _, cx| {
                v.write_package(Some(PackageWriting::Name), cx)
            });
            return row().child(make).child(report);
        }
        let asking = packages.asking.as_ref().filter(|asking| {
            matches!(asking, PackageChange::Install { consent, .. } if consent.id == package.id)
        });
        if let Some(asking @ PackageChange::Install { consent, key, .. }) = asking {
            let (label, about) = match &consent.key {
                None => (Msg::MktInstall, None),
                Some(_) => (
                    Msg::MktAcceptKey,
                    Some(tf(Msg::MktKeyChangedAbout, &[("key", key)])),
                ),
            };
            let changed = about.is_some().then(|| heading(t(Msg::MktKeyChanged)));
            let into = consent
                .server
                .as_ref()
                .and_then(|id| self.state.servers.iter().find(|s| &s.id == id));
            let into = into.map(|server| tf(Msg::MktInto, &[("name", &server.name)]));
            let yes = self.package_button("package-yes".into(), label, name, asking.clone(), cx);
            let question = format!("{name} {}?", consent.version);
            return div()
                .flex()
                .flex_col()
                .gap_1()
                .children(changed)
                .children(about.map(|text| line(text, RED)))
                .children(into.map(|text| line(text, GREY)))
                .child(kit::strong(question))
                .child(row().child(yes).child(self.no_package(cx)));
        }
        let install = |label: Msg| {
            let label = t(label);
            let press = Press::new("package-install", format!("{label}: {name}"));
            let look = kit::button(label, kit::Look::Primary);
            self.press(look, press.cannot(halted), cx, |v, _, cx| {
                v.act(|s| s.install_open_package(), cx);
                cx.notify();
            })
        };
        let newer = here.is_some_and(|here| here.update.is_some());
        let label = match (newer, package.kind.as_str()) {
            (true, _) => Msg::MktUpdateNow,
            (_, "theme") => Msg::MktUseTheme,
            _ => Msg::MktInstall,
        };
        let may = (here.is_none() || newer).then(|| install(label));
        row()
            .children(may)
            .children(here.map(|here| self.remove_button(here, cx)))
            .child(report)
    }

    fn report_reasons(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let Some(PackageWriting::Report(chosen)) = self.state.social.packages.writing else {
            return None;
        };
        let reasons = REPORT_REASONS.iter().enumerate().map(|(at, (key, label))| {
            let key = format!("package-reason-{key}");
            self.chip(key, t(*label), at == chosen, cx, move |v, cx| {
                v.write_package(Some(PackageWriting::Report(at)), cx)
            })
        });
        Some(row().children(reasons))
    }
}
