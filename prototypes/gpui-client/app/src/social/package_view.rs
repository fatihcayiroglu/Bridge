//! The panel of the marketplace.

use bridge_net::{InstalledPackage, Package, PackageDetail, Publisher};
use gpui::{AnyElement, Context, IntoElement, div, prelude::*};

use super::packages::{REPORT_REASONS, obstacles, permission};
use super::view::{GREY, RED, YELLOW, heading, line, panel, row, state_of};
use super::{PackageChange, PackageView, PackageWriting};
use crate::i18n::{self, Msg, t, tf};
use crate::kit;
use crate::press::Press;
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
        let Some(one) = packages.opened() else {
            let state = state_of(&packages.detail, false, Msg::MktFailed, Msg::MktNone);
            return view.children(state);
        };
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
            .child(made_by(&package.publisher))
            .child(line(about, GREY))
            .children(description.map(|text| div().child(text.clone())))
            .children(changes.map(|text| line(text.clone(), GREY)))
            .children(self.wishes(package))
            .children(obstacles(package).map(|why| line(why, YELLOW)))
            .child(self.package_actions(one, cx))
    }

    /// What it asks to be allowed. Shown before anybody can agree to it.
    fn wishes(&self, package: &Package) -> Vec<gpui::Div> {
        if package.permissions.is_empty() {
            return vec![line(t(Msg::MktWantsNothing), GREY)];
        }
        let all = package.permissions.iter();
        let all = all.map(|name| div().child(format!("• {}", permission(name))));
        [heading(t(Msg::MktWants))].into_iter().chain(all).collect()
    }

    fn package_actions(&self, one: &PackageDetail, cx: &Context<Self>) -> gpui::Div {
        let packages = &self.state.social.packages;
        let package = &one.package;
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
            let make = self.small(
                "package-use".into(),
                Msg::MktUseTemplate,
                name,
                cx,
                |v, cx| v.write_package(Some(PackageWriting::Name), cx),
            );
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
            self.small("package-install".into(), label, name, cx, |v, cx| {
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
