// client/js/core/reaction-rules.ts — words for the rules of roles by reaction (server/lib/reactionRoles.ts).

import { t } from './i18n/index.ts';

export interface ReactionRule {
  _id: string; serverId?: string; channelId?: string; messageId?: string; emoji?: string; roleId?: string;
  exclusive?: boolean; byPlatform?: boolean;
  /** Only for whoever may change rules. */
  works?: boolean; needsAnotherRole?: boolean;
  /** Only in the administration panel. */
  serverName?: string | null; roleName?: string | null;
}

/** The longest reaction the server takes. */
export const MAX_EMOJI = 32;

const REFUSALS: Readonly<Record<string, { labelKey: string }>> = {
  role_has_rights_over_others: { labelKey: 'rr_err_rights' },
  too_many_rules: { labelKey: 'rr_err_too_many' },
};
const BY_STATUS: Readonly<Record<number, { labelKey: string }>> = {
  403: { labelKey: 'rr_err_forbidden' },
  404: { labelKey: 'rr_err_not_found' },
  409: { labelKey: 'rr_err_exists' },
};

/** Why the server refused a rule, in the reader's language; null when it is nothing particular to rules. */
export async function ruleRefusal(answer: Response): Promise<string | null> {
  const body = await answer.json().catch(() => null) as { error?: unknown } | null;
  const code = String(body?.error);
  const option = Object.prototype.hasOwnProperty.call(REFUSALS, code) ? REFUSALS[code] : BY_STATUS[answer.status];
  return option ? t(option.labelKey) : null;
}

const NOTES: ReadonlyArray<{ when: (rule: ReactionRule) => boolean; labelKey: string }> = [
  { when: (rule) => rule.works === false, labelKey: 'rr_rests' },
  { when: (rule) => rule.works !== false && rule.needsAnotherRole === true, labelKey: 'rr_needs_role' },
  { when: (rule) => rule.byPlatform === true, labelKey: 'rr_by_platform' },
];
/** What whoever looks after the rule should know about it. */
export const ruleNotes = (rule: ReactionRule): string[] => NOTES.filter(({ when }) => when(rule)).map((option) => t(option.labelKey));
