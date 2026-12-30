// client/js/core/status/status-names.ts — the names of an incident's stages, severities and the parts of the service,
// in the person's language. One place, so the catalogue check sees every key.
import { t } from '../i18n/reactive.svelte.ts';

export const STATUS_STAGE_KEYS: Record<string, string> = {
  investigating: 'sts_stage_investigating', identified: 'sts_stage_identified',
  monitoring: 'sts_stage_monitoring', resolved: 'sts_stage_resolved',
};

export const STATUS_SEVERITY_KEYS: Record<string, string> = {
  minor: 'ainc_minor', major: 'ainc_major', critical: 'ainc_critical',
};

export const STATUS_PART_KEYS: Record<string, string> = {
  messaging: 'sts_part_messaging', voice: 'sts_part_voice', media: 'sts_part_media', 'sign-in': 'sts_part_sign_in',
};

export const stageName = (stage: string): string => t(STATUS_STAGE_KEYS[stage] ?? 'sts_stage_investigating');
export const severityName = (severity: string): string => t(STATUS_SEVERITY_KEYS[severity] ?? 'ainc_minor');
export const partName = (part: string): string => t(STATUS_PART_KEYS[part] ?? 'sts_part_messaging');
