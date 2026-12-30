//! The panels that look after a server (members' cases, roles, AutoMod), those about other servers
//! and the data of the account, and the search.

use gpui::{AnyElement, Div, SharedString};

use super::*;
use crate::icons::Icon;
use crate::kit::{self, Look, card, quiet as small_words, strong};
use crate::messaging::Face;
use crate::moderation::automod::{self, ACTIONS, KINDS, RuleDraft};
use crate::social::view::{heading, line, row};

const QUIET: theme::Paint = theme::MUTED;

/// The inside of a panel: everything below everything, and it scrolls.
pub(super) fn page(id: &'static str) -> gpui::Stateful<Div> {
    div()
        .id(id)
        .size_full()
        .overflow_y_scroll()
        .track_scroll(&crate::a11y::scroller(id))
        .flex()
        .flex_col()
        .gap_2()
        .px_3()
        .py_3()
        .text_size(kit::text(kit::NOTE))
}

pub(super) fn failed(about: Msg, error: Option<&String>) -> Option<Div> {
    let error = error?;
    let words = i18n::tf(Msg::LabeledError, &[("label", i18n::t(about))]);
    Some(line(format!("{words}: {error}"), theme::WARN))
}

/// `AUTOMOD_RULE_CREATE` as somebody would write it.
fn deed(action: &str) -> String {
    let words = action.replace(['_', '.'], " ").to_lowercase();
    let mut letters = words.chars();
    let first = letters.next().map(|c| c.to_uppercase().to_string());
    first.unwrap_or_default() + letters.as_str()
}

/// What the server found when it read the sealed log again, and what it cannot know.
fn log_report_lines(report: &bridge_net::models::LogReport) -> Vec<String> {
    let counted = |msg, count: u64| i18n::fill(i18n::t(msg), &[("count", &count.to_string())]);
    let mut lines = vec![match report.intact {
        true => counted(Msg::AuditLogIntact, report.sealed),
        false => counted(Msg::AuditLogBroken, report.problem_count),
    }];
    if report.before_seals > 0 {
        lines.push(counted(Msg::AuditLogBefore, report.before_seals));
    }
    if report.let_go > 0 {
        lines.push(counted(Msg::AuditLogLetGo, report.let_go));
    }
    if report.heads_compared > 0 {
        lines.push(counted(Msg::AuditLogCompared, report.heads_compared));
    } else if let Some(head) = &report.head {
        let with = [("seq", &*head.seq.to_string()), ("seal", &*head.seal)];
        lines.push(i18n::fill(i18n::t(Msg::AuditLogHead), &with));
    }
    lines
}

fn log_report(report: &bridge_net::models::LogReport) -> Div {
    let mut lines = log_report_lines(report).into_iter();
    let first = strong(lines.next().unwrap_or_default());
    let first = match report.intact {
        true => first,
        false => first.text_color(theme::rgb(theme::DANGER)),
    };
    card().child(first).children(lines.map(small_words))
}

impl ClientView {
    /// A heading, and the button that asks the server again.
    fn head(
        &self,
        words: impl Into<String>,
        key: &'static str,
        cx: &Context<Self>,
        run: impl Fn(&mut AppState) -> Vec<Command> + 'static,
    ) -> Div {
        let words: String = words.into();
        let press = Press::new(key, i18n::t(Msg::Refresh));
        let again = self.icon_button(press, Icon::Retry, false, cx, move |v, _, cx| {
            v.act(&run, cx);
            cx.notify();
        });
        div()
            .flex_none()
            .flex()
            .items_center()
            .justify_between()
            .child(kit::overline(words))
            .child(again)
    }

    pub(super) fn moderation_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let moderation = self.state.moderation.as_ref()?;
        let t = i18n::t;
        let deeds = [
            ("timeout", Msg::ModerationTimeoutFive, Look::Soft),
            ("kick", Msg::KickMember, Look::Danger),
            ("ban", Msg::BanMember, Look::Danger),
            ("unban", Msg::UnbanMember, Look::Soft),
        ];
        let deeds = deeds.into_iter().enumerate();
        let deeds = deeds.map(|(index, (action, label, look))| {
            let press = Press::new(format!("moderation-member-action-{index}"), t(label));
            self.press(kit::button(t(label), look), press, cx, move |v, _, cx| {
                v.request_member_confirmation(action, cx)
            })
        });
        let member = card()
            .child(self.member_picker(cx))
            .child(t(Msg::ModerationReason))
            .child(self.apart(crate::forms::Field::ActionReason))
            .child(row().children(deeds));

        let reports = self.head(t(Msg::Reports), "load-reports-btn", cx, |s| {
            let server = s.selected_server.clone().unwrap_or_default();
            let mut all = s.load_reports(&server);
            all.extend(s.load_bans(&server));
            all.extend(s.load_audit_log(&server, 50, 0));
            all
        });
        let state = match moderation.reports_error.as_ref() {
            _ if moderation.reports_loading => Some(line(t(Msg::Loading), QUIET)),
            Some(e) => failed(Msg::Reports, Some(e)),
            None if moderation.reports.is_empty() => Some(line(t(Msg::NoReports), QUIET)),
            None => None,
        };
        let rows = moderation.reports.iter().enumerate();
        let rows = rows.map(|(ix, report)| self.report_card(ix, report, cx));

        let bans = moderation.bans.iter().map(|ban| {
            let why = ban.reason.clone().unwrap_or_default();
            let id = ban.user_id.clone();
            let key = format!("unban-{id}");
            let unban = self.small(key, Msg::UnbanMember, ban.name(), cx, move |v, cx| {
                let server = v.state.selected_server.clone().unwrap_or_default();
                v.state.confirm_destructive("unban", &server, &id, "");
                cx.notify();
            });
            let who = div()
                .min_w_0()
                .flex_1()
                .child(strong(ban.name().to_string()))
                .when(!why.is_empty(), |d| d.child(small_words(why)));
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(self.face(ban.name(), None, 28.))
                .child(who)
                .child(unban)
        });
        let bans: Vec<_> = bans.collect();
        let log = moderation.audit_log.iter().map(|entry| {
            let given = |text: &Option<String>| text.clone().unwrap_or_default();
            // Some details are written for programs.
            let detail = given(&entry.detail);
            let detail = Some(detail).filter(|d| !d.is_empty() && !d.starts_with(['{', '[']));
            let mut who = vec![given(&entry.actor_name), given(&entry.target_name)];
            who.retain(|name| !name.is_empty());
            let mut about = vec![who.join(" → ")];
            about.extend(entry.created_at.map(|at| time_of(at as i64)));
            about.retain(|part| !part.is_empty());
            div()
                .child(deed(entry.action.as_deref().unwrap_or_default()))
                .children(detail.map(small_words))
                .child(small_words(about.join(" · ")))
        });
        let log: Vec<_> = log.collect();
        let answers = [
            ("resolve_report", Msg::ResolveReport),
            ("dismiss_report", Msg::DismissReport),
        ];
        let answers = answers.into_iter().enumerate();
        let answers = answers.map(|(index, (action, label))| {
            let press = Press::new(format!("moderation-report-action-{index}"), t(label));
            let look = kit::button(t(label), Look::Soft);
            self.press(look, press, cx, move |v, _, cx| {
                v.request_report_confirmation(action, cx)
            })
        });
        let panel = page("moderation-panel")
            .child(member)
            .child(reports)
            .children(state)
            .children(rows)
            .when(!moderation.reports.is_empty(), |panel| {
                panel.child(row().children(answers))
            })
            .children(failed(Msg::BannedMembers, moderation.bans_error.as_ref()))
            .when(!bans.is_empty(), |panel| {
                panel
                    .child(heading(t(Msg::BannedMembers)))
                    .child(card().children(bans))
            })
            .children(failed(Msg::AuditLog, moderation.audit_error.as_ref()))
            .when(!log.is_empty(), |panel| {
                panel
                    .child(heading(t(Msg::AuditLog)))
                    .child(row().child(self.press(
                        kit::button(t(Msg::AuditLogCheck), Look::Soft),
                        Press::new("audit-log-check", t(Msg::AuditLogCheck)),
                        cx,
                        |v, _, cx| {
                            let server = v.state.selected_server.clone().unwrap_or_default();
                            v.act(|s| s.verify_audit_log(&server), cx);
                            cx.notify();
                        },
                    )))
                    .children(moderation.audit_report.as_ref().map(log_report))
                    .child(card().children(log))
            });
        Some(panel.into_any_element())
    }

    fn report_card(
        &self,
        ix: usize,
        report: &crate::moderation::ReportRow,
        cx: &Context<Self>,
    ) -> AnyElement {
        let moderation = self.state.moderation.as_ref();
        let on = moderation.and_then(|m| m.selected_report_idx) == Some(ix);
        let lines = report.lines(i18n::locale());
        let press = Press::new(format!("moderation-report-{ix}"), lines.join(", ")).on(on);
        let words = lines.into_iter().enumerate().map(|(at, words)| match at {
            // What was written stands out from what is said about it.
            1 => div().child(words),
            _ => small_words(words),
        });
        let edge = if on {
            theme::CHOSEN_EDGE
        } else {
            theme::RAISED
        };
        let look = card()
            .border_1()
            .border_color(theme::rgb(edge))
            .children(words);
        self.press(look, press, cx, move |v, _, cx| {
            // Selection alone never resolves a report.
            v.state.confirm_destructive_cancel();
            if let Some(m) = v.state.moderation.as_mut() {
                m.selected_report_idx = Some(ix);
            }
            cx.notify();
        })
        .into_any_element()
    }

    pub(super) fn roles_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let moderation = self.state.moderation.as_ref()?;
        let server = self.state.selected_server.clone().unwrap_or_default();
        let roles = moderation.roles.iter().enumerate();
        let roles = roles.filter(|(_, role)| role.server_id == server);
        let roles: Vec<_> = roles
            .map(|(ix, role)| self.role_card(ix, role, cx))
            .collect();
        let head = match roles.len() {
            0 => i18n::t(Msg::NoRolesFound).to_string(),
            n => i18n::tf(Msg::RolesN, &[("n", &n.to_string())]),
        };
        let head = self.head(head, "load-roles-btn", cx, |s| {
            let server = s.selected_server.clone().unwrap_or_default();
            let mut all = s.load_roles(&server);
            all.extend(s.load_reaction_roles());
            all
        });
        let panel = page("roles-panel")
            .child(card().child(self.member_picker(cx)))
            .child(head)
            .children(roles)
            .child(self.reaction_roles(cx))
            .children(self.reaction_role_form(cx))
            .children(self.role_form(cx));
        Some(panel.into_any_element())
    }

    fn role_card(&self, ix: usize, role: &bridge_net::Role, cx: &Context<Self>) -> Div {
        let color = u32::from_str_radix(role.color.trim_start_matches('#'), 16);
        let color = gpui::rgb(color.unwrap_or(0x99aab5));
        let name = role.name.as_str();
        let give = |action: &'static str, key: &str, label| {
            let (server, id) = (role.server_id.clone(), role.id.clone());
            self.small(format!("{key}-{ix}"), label, name, cx, move |v, cx| {
                v.request_role_confirmation(action, &server, &id, cx)
            })
        };
        let key = format!("role-edit-{ix}");
        let change = self.small(key, Msg::EditRole, name, cx, move |v, cx| {
            v.write_role(Some(ix), cx)
        });
        let (server, id) = (role.server_id.clone(), role.id.clone());
        let label = i18n::t(Msg::Delete);
        let look = kit::button(label, Look::Danger);
        let press = Press::new(format!("role-delete-{ix}"), format!("{label}: {name}"));
        let delete = self.press(look, press, cx, move |v, _, cx| {
            v.state.confirm_destructive("delete_role", &server, &id, "");
            cx.notify();
        });
        let allowed = crate::moderation::permission_names(role.permissions);
        let dot = div().size(px(12.)).flex_none().rounded(px(6.)).bg(color);
        card()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(dot)
                    .child(strong(role.name.clone())),
            )
            .when(!allowed.is_empty(), |card| card.child(small_words(allowed)))
            .child(
                row()
                    .child(give(
                        "assign_role",
                        "assign-role",
                        Msg::ModerationAssignRole,
                    ))
                    .child(give(
                        "remove_role",
                        "remove-role",
                        Msg::ModerationRemoveRole,
                    ))
                    .child(change)
                    .child(delete),
            )
    }

    pub(super) fn automod_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let moderation = self.state.moderation.as_ref()?;
        let server = self.state.selected_server.clone().unwrap_or_default();
        let rules = moderation.automod_rules.iter().enumerate();
        let rules = rules.filter(|(_, rule)| rule.server_id == server);
        let rules: Vec<_> = rules
            .map(|(ix, rule)| self.rule_card(ix, rule, cx))
            .collect();
        let write = match &moderation.rule {
            Some(draft) => self.rule_form(draft, cx),
            None => {
                let label = i18n::t(Msg::AddAutoModRule);
                let look = kit::button(label, Look::Primary);
                let press = Press::new("automod-create", label);
                let button = self.press(look, press, cx, |v, _, cx| {
                    let (draft, written) = RuleDraft::new();
                    v.write_rule(draft, written, cx);
                });
                div().flex_none().flex().child(button)
            }
        };
        let head = match rules.len() {
            0 => i18n::t(Msg::NoAutoModRules).to_string(),
            n => i18n::tf(Msg::RulesN, &[("n", &n.to_string())]),
        };
        let head = self.head(head, "load-automod-btn", cx, |s| {
            let server = s.selected_server.clone().unwrap_or_default();
            s.load_automod(&server)
        });
        let panel = page("automod-panel")
            .child(head)
            .children(failed(Msg::AutoMod, moderation.automod_error.as_ref()))
            .children(rules)
            .child(write);
        Some(panel.into_any_element())
    }

    fn rule_card(&self, ix: usize, rule: &bridge_net::AutomodRule, cx: &Context<Self>) -> Div {
        let t = i18n::t;
        let name = automod::kind_of(&rule.rule_type).map(|kind| t(kind.label));
        let name = name.unwrap_or(&rule.rule_type).to_string();
        let on = rule.enabled;
        let (server, id) = (rule.server_id.clone(), rule.id.clone());
        let config = rule.config.clone();
        let label = t(if on { Msg::StateOn } else { Msg::StateOff });
        let press = Press::new(format!("automod-toggle-{ix}"), format!("{name}: {label}"));
        let toggle = self.press(kit::chip(label, on), press.on(on), cx, move |v, _, cx| {
            let config = config.clone();
            v.act(|s| s.update_automod_rule(&server, &id, config, !on), cx)
        });
        let change = RuleDraft::of(rule).map(|(draft, written)| {
            let key = format!("automod-edit-{ix}");
            self.small(key, Msg::EditRole, &name, cx, move |v, cx| {
                v.write_rule(draft.clone(), written.clone(), cx)
            })
        });
        let (server, id) = (rule.server_id.clone(), rule.id.clone());
        let label = t(Msg::Delete);
        let look = kit::button(label, Look::Danger);
        let press = Press::new(format!("automod-delete-{ix}"), format!("{label}: {name}"));
        let delete = self.press(look, press, cx, move |v, _, cx| {
            let state = &mut v.state;
            state.confirm_destructive("delete_automod", &server, &id, "");
            cx.notify();
        });
        let does = automod::summary(rule);
        card()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(strong(name.clone()))
                    .child(toggle),
            )
            .when(!does.is_empty(), |card| card.child(small_words(does)))
            .child(row().children(change).child(delete))
    }

    /// Put a rule into the form.
    fn write_rule(&mut self, draft: RuleDraft, written: automod::Written, cx: &mut Context<Self>) {
        for (field, text) in self.rule_fields().into_iter().zip(&written) {
            field.update(cx, |f, cx| f.set_text(text, cx));
        }
        if let Some(m) = self.state.moderation.as_mut() {
            m.rule = Some(draft);
        }
        cx.notify();
    }

    fn rule_fields(&self) -> [Entity<TextField>; 4] {
        [
            self.rule_words.clone(),
            self.rule_limit.clone(),
            self.rule_window.clone(),
            self.rule_minutes.clone(),
        ]
    }

    pub(crate) fn submit_rule(&mut self, cx: &mut Context<Self>) {
        let written = self.rule_fields().map(|f| f.read(cx).text().to_string());
        let server = self.state.selected_server.clone().unwrap_or_default();
        self.act(|s| s.submit_rule(&server, &written), cx);
        cx.notify();
    }

    pub(crate) fn cancel_rule(&mut self, cx: &mut Context<Self>) {
        if let Some(m) = self.state.moderation.as_mut() {
            m.rule = None;
        }
        cx.notify();
    }

    /// One of the choices of a rule that is being written.
    fn rule_choice(
        &self,
        key: String,
        label: impl Into<SharedString>,
        on: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut RuleDraft) + 'static,
    ) -> gpui::Stateful<Div> {
        let label = label.into();
        let press = Press::new(key, label.to_string()).on(on);
        self.press(kit::chip(label, on), press, cx, move |v, _, cx| {
            let moderation = v.state.moderation.as_mut();
            if let Some(draft) = moderation.and_then(|m| m.rule.as_mut()) {
                let kind = draft.kind;
                run(draft);
                draft.error = None;
                if draft.kind != kind {
                    // The limits of one kind mean nothing to another.
                    let usual = draft.kind().limit.map(|limit| limit.1.to_string());
                    let usual = usual.unwrap_or_default();
                    v.rule_limit.update(cx, |f, cx| f.set_text(&usual, cx));
                }
            }
            cx.notify();
        })
    }

    fn rule_form(&self, draft: &RuleDraft, cx: &Context<Self>) -> Div {
        let t = i18n::t;
        // What a rule looks for stays as it is once there is one.
        let kinds = draft.id.is_none().then(|| {
            row().children(KINDS.iter().enumerate().map(|(ix, kind)| {
                let key = format!("rule-kind-{ix}");
                let on = draft.kind == ix;
                self.rule_choice(key, t(kind.label), on, cx, move |d| d.kind = ix)
            }))
        });
        let actions = ACTIONS.iter().enumerate().map(|(ix, (_, label))| {
            let key = format!("rule-action-{ix}");
            let on = draft.action == ix;
            self.rule_choice(key, t(*label), on, cx, move |d| d.action = ix)
        });
        let actions: Vec<_> = actions.collect();
        let server = self.state.selected_server.as_deref().unwrap_or_default();
        let roles = self.state.moderation.iter().flat_map(|m| &m.roles);
        let roles = roles.filter(|r| r.server_id == server && r.id != "__everyone__");
        let roles = roles.map(|role| {
            let key = format!("rule-role-{}", role.id);
            let on = draft.exempt.contains(&role.id);
            let id = role.id.clone();
            self.rule_choice(key, role.name.clone(), on, cx, move |draft| {
                match draft.exempt.iter().position(|role| *role == id) {
                    Some(at) => drop(draft.exempt.remove(at)),
                    // The server takes ten.
                    None if draft.exempt.len() < 10 => draft.exempt.push(id.clone()),
                    None => {}
                }
            })
        });
        let roles: Vec<_> = roles.collect();
        let channels = self.state.text_channels(server).into_iter();
        let channels = channels.filter(|c| c.kind != "forum").map(|channel| {
            let key = format!("rule-log-{}", channel.id);
            let on = draft.log.as_ref() == Some(&channel.id);
            let name = format!("#{}", channel.name);
            let id = channel.id.clone();
            self.rule_choice(key, name, on, cx, move |draft| {
                let other = draft.log.as_ref() != Some(&id);
                draft.log = other.then(|| id.clone());
            })
        });
        let channels: Vec<_> = channels.collect();
        let form = crate::forms::rule(i18n::locale(), &self.state);
        card()
            .children(kinds)
            .child(heading(t(Msg::RuleThen)))
            .child(row().children(actions))
            .when(!roles.is_empty(), |card| {
                card.child(heading(t(Msg::RuleExempt)))
                    .child(row().children(roles))
            })
            .when(!channels.is_empty(), |card| {
                card.child(heading(t(Msg::RuleLog)))
                    .child(row().children(channels))
            })
            .children(form.map(|form| self.form_view(&form, cx)))
    }

    /// Servers anybody may join.
    pub(super) fn community_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let moderation = self.state.moderation.as_ref()?;
        let t = i18n::t;
        let servers = &moderation.community_servers;
        let state = match servers.len() {
            0 if moderation.community_loading => t(Msg::Loading).to_string(),
            0 => t(Msg::NoCommunityServers).to_string(),
            n => i18n::tf(Msg::ServersN, &[("n", &n.to_string())]),
        };
        let cards = servers.iter().enumerate().map(|(ix, server)| {
            let joined = moderation.community_joined_ids.contains(&server.id)
                || self.state.servers.iter().any(|s| s.id == server.id);
            let pending = moderation.community_join_pending.as_ref();
            let label = match pending {
                _ if joined => t(Msg::Joined),
                Some(id) if *id == server.id => t(Msg::Joining),
                _ => t(Msg::Join),
            };
            let join = if !joined && pending.is_none() {
                let id = server.id.clone();
                let name = format!("{label}: {}", server.name);
                let press = Press::new(format!("community-join-{ix}"), name);
                let look = kit::button(label, Look::Primary);
                // The server decides whether this account may join.
                self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| s.join_community_server(&id), cx)
                })
                .into_any_element()
            } else {
                small_words(label).into_any_element()
            };
            let count = server.member_count.to_string();
            let mut facts = vec![format!("{}: {count}", t(Msg::Members))];
            facts.extend(server.category.clone().filter(|c| !c.is_empty()));
            if server.featured {
                facts.push(format!("★ {}", t(Msg::ColumnFeatured)));
            }
            let about = server.description.clone().filter(|d| !d.is_empty());
            let names = div()
                .min_w_0()
                .flex_1()
                .child(strong(server.name.clone()))
                .child(small_words(facts.join(" · ")));
            card()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .child(self.face(&server.name, None, 40.))
                        .child(names)
                        .child(join),
                )
                .children(about)
        });
        let cards: Vec<_> = cards.collect();
        let head = self.head(state, "load-community-btn", cx, |s| s.load_community());
        let panel = page("community-panel")
            .child(head)
            .children(failed(Msg::Community, moderation.community_error.as_ref()))
            .children(cards);
        Some(panel.into_any_element())
    }

    /// Everything the server keeps about this account, to take along.
    pub(super) fn portability_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let m = self.state.moderation.as_ref()?;
        let t = i18n::t;
        let summary = match &m.portability {
            Some(export) => {
                let facts = [
                    (Msg::ExportAccount, export.username.to_string()),
                    (Msg::ExportServers, export.servers.len().to_string()),
                    (Msg::ExportChannels, export.channels.len().to_string()),
                    (Msg::ExportMessages, export.messages_count.to_string()),
                    (Msg::ExportWithheld, export.withheld.len().to_string()),
                ];
                let facts = facts.map(|(msg, value)| i18n::tf(msg, &[("value", &value)]));
                let label = t(Msg::DownloadExport);
                let look = kit::button(label, Look::Primary);
                let press = Press::new("download-portability-btn", label);
                let get = self.press(look, press, cx, |v, _, cx| {
                    v.act(|s| s.download_portability(), cx);
                    cx.notify();
                });
                card()
                    .children(facts.map(|fact| div().child(fact)))
                    .child(div().flex().pt_1().child(get))
            }
            None => div(),
        };
        // First what there is to know about the own data, then about that of a server.
        type Save = fn(&mut AppState) -> Vec<Command>;
        let files = [
            (
                "",
                "save-portability-btn",
                &m.portability_download,
                &m.portability_download_error,
                &m.portability_download_saved,
                AppState::save_portability_download as Save,
            ),
            (
                t(Msg::ServerExport),
                "save-server-portability-btn",
                &m.server_portability_download,
                &m.server_portability_download_error,
                &m.server_portability_download_saved,
                AppState::save_server_portability_download,
            ),
        ];
        let mut told = vec![];
        for (whose, key, file, error, saved, save) in files {
            let said = |sign: &str, words: String, ground, paint| {
                let whose = match whose {
                    "" => String::new(),
                    whose => format!("{whose} · "),
                };
                card()
                    .bg(theme::rgb(ground))
                    .text_color(theme::rgb(paint))
                    .child(format!("{sign} {whose}{words}"))
            };
            if let Some((data, name)) = file {
                let bytes = data.len().to_string();
                let about = [("file", name.as_str()), ("bytes", bytes.as_str())];
                let words = i18n::tf(Msg::DownloadComplete, &about);
                let label = t(Msg::SaveToDownloads);
                let look = kit::button(label, Look::Soft).text_color(theme::rgb(theme::TEXT));
                let button = self.press(look, Press::new(key, label), cx, move |v, _, cx| {
                    v.act(save, cx);
                    cx.notify();
                });
                let words = said("✓", words, theme::GOOD_BACK, theme::GOOD);
                told.push(words.child(div().flex().child(button)));
            }
            if let Some(error) = error {
                let words = i18n::tf(Msg::DownloadFailed, &[("error", error)]);
                told.push(said("✗", words, theme::BAD_BACK, theme::BAD));
            }
            if let Some(path) = saved {
                let words = i18n::tf(Msg::SavedTo, &[("path", path)]);
                told.push(said("✓", words, theme::GOOD_BACK, theme::GOOD));
            }
        }
        let known = m.portability.is_some();
        let state = [Msg::NoExportData, Msg::ExportSummary][usize::from(known)];
        let head = self.head(t(state), "load-portability-btn", cx, |s| {
            s.load_portability()
        });
        let panel = page("portability-panel")
            .child(head)
            .children(failed(Msg::Portability, m.portability_error.as_ref()))
            .child(summary)
            .children(told);
        Some(panel.into_any_element())
    }

    pub(crate) fn submit_search(&mut self, cx: &mut Context<Self>) {
        let text = self.search_text.read(cx).text().to_string();
        let server = self.state.selected_server.clone().unwrap_or_default();
        self.act(|s| s.start_search(&server, &text), cx);
        cx.notify();
    }

    /// What to look for, and what was found.
    pub(super) fn search_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let t = i18n::t;
        let form = crate::forms::search(i18n::locale(), &self.state);
        let panel = page("search-panel")
            .key_context(CTX_SEARCH)
            .track_focus(&self.search_focus)
            .children(form.map(|form| self.form_view(&form, cx)));
        let Some(search) = self.state.search.as_ref() else {
            return Some(panel.into_any_element());
        };
        let count = search.hits.len();
        let state = match search.error.as_ref() {
            _ if search.loading && count == 0 => line(t(Msg::Searching), QUIET),
            Some(e) => line(format!("{}: {e}", t(Msg::SearchFailed)), theme::WARN),
            None if count == 0 => line(t(Msg::SearchNoResults), QUIET),
            None => line(
                i18n::tf(Msg::SearchResults, &[("n", &count.to_string())]),
                QUIET,
            ),
        };
        let hits = search.hits.iter().enumerate();
        let hits = hits.map(|(ix, hit)| self.hit(ix, hit, search.selected == ix, cx));
        let hits: Vec<_> = hits.collect();
        let more = search.has_more && !search.loading;
        let more = more.then(|| {
            self.small("search-more".into(), Msg::MoreResults, "", cx, |v, cx| {
                v.act(|s| s.load_older_search(), cx);
                cx.notify();
            })
        });
        let panel = panel
            .child(state)
            .children(hits)
            .children(more.map(|more| div().flex_none().flex().child(more)));
        Some(panel.into_any_element())
    }

    fn hit(&self, ix: usize, hit: &Hit, on: bool, cx: &Context<Self>) -> AnyElement {
        let none = String::new;
        let (name, about, text, face) = match hit {
            Hit::Message { message } => {
                let m = &message.message;
                let channel = message.channel_name.clone().or_else(|| {
                    let mut known = self.state.channels.values().flatten();
                    let known = known.find(|c| c.id == m.channel_id);
                    known.map(|c| c.name.clone())
                });
                let channel = channel.map(|name| format!("#{name} · "));
                let at = time_of(m.created_at as i64);
                let about = format!("{}{at}", channel.unwrap_or_default());
                let face = Face::of(&m.extra);
                (m.author_name.clone(), about, m.content.clone(), Some(face))
            }
            Hit::Channel { channel } => (format!("#{}", channel.name), none(), none(), None),
            Hit::Member { user } => {
                let about = format!("@{}", user.username);
                let face = Face::of(&user.extra);
                (user.display_name.clone(), about, none(), Some(face))
            }
        };
        let mut read = vec![name.as_str(), &about, &text];
        read.retain(|part| !part.is_empty());
        let press = Press::new(format!("search-hit-{ix}"), read.join(", "));
        let press = press.node(a11y::search_hit_id(ix));
        let edge = if on {
            theme::CHOSEN_EDGE
        } else {
            theme::RAISED
        };
        let picture = face.map(|face| self.face(&name, Some(&face), 24.));
        let look = card()
            .key_context(CTX_SEARCH)
            .border_1()
            .border_color(theme::rgb(edge))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .children(picture)
                    .child(strong(name.clone()))
                    .child(small_words(about).flex_none()),
            )
            .when(!text.is_empty(), |d| {
                d.child(div().line_clamp(4).child(text.clone()))
            });
        self.press(look, press, cx, move |v, _, cx| v.open_hit(ix, cx))
            .into_any_element()
    }

    /// Go to what was found.
    pub(super) fn open_hit(&mut self, ix: usize, cx: &mut Context<Self>) {
        let Some(search) = self.state.search.as_mut() else {
            return;
        };
        let Some(hit) = search.hits.get(ix).cloned() else {
            return;
        };
        search.selected = ix;
        let server = self.state.hit_server_id(&hit);
        if let Some(server) = server.filter(|id| self.state.selected_server.as_ref() != Some(id)) {
            self.select_server(&server, cx);
        }
        match hit {
            Hit::Message { message } => {
                let message = message.message;
                self.show_message(&message.channel_id, &message.id, cx);
            }
            Hit::Channel { channel } => self.select_channel(&channel.id, cx),
            Hit::Member { user } => {
                self.member_filter.update(cx, |f, cx| f.set_text("", cx));
                self.toggle_panel(Panel::Members, cx);
                self.state.social.members.picked = Some(user.id);
            }
        }
        cx.notify();
    }

    /// Bring a message into view, however long ago it was written.
    pub fn show_message(&mut self, channel: &str, id: &str, cx: &mut Context<Self>) {
        self.shell.home = false;
        self.navigate(|s| s.seek(channel, id), cx);
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::deed;

    #[test]
    fn a_deed_is_written_as_words() {
        assert_eq!(deed("AUTOMOD_RULE_CREATE"), "Automod rule create");
        assert_eq!(deed("raid_lockdown_auto"), "Raid lockdown auto");
        assert_eq!(deed(""), "");
    }
}

#[cfg(test)]
mod log_report_tests {
    use super::log_report_lines;

    #[test]
    fn it_says_what_was_found_and_what_cannot_be_known() {
        let mut report = bridge_net::models::LogReport {
            intact: true,
            sealed: 12,
            before_seals: 0,
            let_go: 0,
            heads_compared: 0,
            head: Some(bridge_net::models::LogHead {
                seq: 12,
                seal: "ab".repeat(32),
            }),
            problem_count: 0,
        };
        let lines = log_report_lines(&report);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("12"));
        assert!(
            lines[1].contains(&"ab".repeat(32)),
            "the end is not vouched for"
        );

        report.intact = false;
        report.problem_count = 3;
        report.before_seals = 4;
        report.let_go = 5;
        report.heads_compared = 6;
        let lines = log_report_lines(&report);
        assert_eq!(lines.len(), 4);
        for (line, count) in lines.iter().zip(["3", "4", "5", "6"]) {
            assert!(line.contains(count), "{line}");
        }
    }
}
