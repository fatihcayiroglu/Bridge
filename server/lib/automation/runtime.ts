// server/lib/automation/runtime.ts — runs the workflows of communities (directive D10-15; engine.ts holds the language).
//
// Who a workflow acts as: the person who made it. Every action is checked against that person's rights in the
// community AT THE MOMENT IT RUNS (send in that channel, give that role to that member, react there). A maker who
// left, or lost the right to manage the community, pauses all their workflows with that reason; nothing runs on
// rights somebody no longer has.
//
// Loops: only what people do starts a workflow. What a workflow posts is a system message, which starts nothing,
// and a role it gives starts nothing either, so no workflow can start itself or another one.
//
// Limits on top of the run budgets of engine.ts (all checked in the shared cache, so they hold across nodes):
//   RUNS_PER_HOUR runs of one workflow, STARTS_PER_MINUTE starts from events, SENDS_PER_MINUTE messages of all the
//   workflows of a community in one channel, and the same text in the same channel once a minute.
// A run that fails counts; FAILURES_TO_PAUSE failed runs in a row pause the workflow with the reason FAILURES.

import { featureOn } from '../labs/switches';
import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import type { Server as SocketServer } from 'socket.io';
import logger from '../logger';
import { cache } from '../redisAdapter';
import { ChannelPages, Channels, Members, Messages, Roles, Servers, Users } from '../../db/repositories';
import { getChannelKeyPackage } from '../channelE2EE';
import { Automations, type Run, type Workflow } from '../../db/repositories/AutomationRepository';
import { hasPermission, PERMS, resolvePermissions, canActOn, canManageRole } from '../permissions';
import { invalidatePerms } from '../permCache';
import { evictSocketsWithoutChannelAccessBestEffort } from '../liveMembership';
import { publishPersistedMessage } from '../channelActivity';
import { invalidateChannelMessages } from '../messageCache';
import { checkMessageContent } from '../messageContentPolicy';
import { normalizeMessageText } from '../storedText';
import { HERE, TASK_TITLE_MAX, compile, nextScheduled, run, startState, type Context, type Effects, type Outcome, type TriggerType } from './engine';

export const RUNS_PER_HOUR = 120;
export const STARTS_PER_MINUTE = 20;
export const SENDS_PER_MINUTE = 5;
export const FAILURES_TO_PAUSE = 5;
export const MAX_WORKFLOWS = 25;
const LEASE_MS = 60_000;
const TICK_MS = 15_000;

let io: SocketServer | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function normaliseRoles(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') { try { const v = JSON.parse(raw); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } }
  return [];
}

/** May this person make and change workflows here: the owner, an administrator, or someone who manages the community. */
export async function mayManage(userId: string, serverId: string): Promise<boolean> {
  const server = await Servers.findById(serverId) as { ownerId?: string } | null;
  if (!server) return false;
  if (server.ownerId === userId) return true;
  if (!await Members.findOne(userId, serverId)) return false;
  const perms = await resolvePermissions(userId, serverId, null);
  return hasPermission(perms, PERMS.MANAGE_SERVER) || hasPermission(perms, PERMS.ADMINISTRATOR);
}

/** The effects of one workflow, acting as its maker. Each returns a code when it may not, or could not, act. */
export function effectsFor(workflow: Workflow, target: { memberId: string | null; messageId: string | null; channelId: string | null }): Effects {
  const author = workflow.createdBy;
  const { serverId } = workflow;
  return async (step, text) => {
    if (!author) return { ok: false, code: 'AUTHOR_GONE' };
    switch (step.action) {
      case 'log':
        return { ok: true, detail: 'log' };
      case 'send_message': {
        const channelId = step.channelId === HERE ? target.channelId : step.channelId!;
        if (!channelId) return { ok: false, code: 'CHANNEL_NOT_FOUND' };
        const channel = await Channels.findByIdAndServer(channelId, serverId) as { type?: string } | null;
        if (!channel || !['text', 'announcement'].includes(String(channel.type || 'text'))) return { ok: false, code: 'CHANNEL_NOT_FOUND' };
        const perms = await resolvePermissions(author, serverId, channelId);
        if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.SEND_MESSAGES)) return { ok: false, code: 'NO_PERMISSION' };
        const content = normalizeMessageText((text ?? '').trim());
        if (!content) return { ok: false, code: 'TEXT_EMPTY' };
        const sends = await cache.increment(`automation:send:${serverId}:${channelId}`, 60);
        if (sends > SENDS_PER_MINUTE) return { ok: false, code: 'SPAM_LIMIT' };
        const same = crypto.createHash('sha256').update(content).digest('hex').slice(0, 24);
        if (await cache.increment(`automation:same:${channelId}:${same}`, 60) > 1) return { ok: false, code: 'DUPLICATE_TEXT' };
        const member = await Members.findOne(author, serverId);
        const user = await Users.findById(author);
        // The text is checked as if the maker had posted it now: their AutoMod rules, words and links.
        const refusal = await checkMessageContent({
          userId: author, serverId, channelId, content, senderPerms: perms,
          memberRoles: (member as { roles?: unknown } | null)?.roles, displayName: user?.displayName || user?.username || workflow.name,
        }, io);
        if (refusal) return { ok: false, code: 'CONTENT_REFUSED' };
        const msg = await Messages.create({
          _id: uuidv4(), channelId, serverId, userId: 'system', username: 'automation', displayName: workflow.name.slice(0, 80),
          avatarColor: '#2d9cdb', avatarUrl: null, content, type: 'system', reactions: {}, createdAt: Date.now(),
        });
        await publishPersistedMessage(io, msg);
        return { ok: true, detail: 'send_message' };
      }
      case 'add_task': {
        // D10-11-16: a task in a channel, as if the maker had written it there now.
        const channelId = step.channelId === HERE ? target.channelId : step.channelId!;
        if (!channelId) return { ok: false, code: 'CHANNEL_NOT_FOUND' };
        const channel = await Channels.findByIdAndServer(channelId, serverId) as { type?: string } | null;
        if (!channel || !['text', 'announcement'].includes(String(channel.type || 'text'))) return { ok: false, code: 'CHANNEL_NOT_FOUND' };
        const perms = await resolvePermissions(author, serverId, channelId);
        if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.READ_HISTORY) || !hasPermission(perms, PERMS.SEND_MESSAGES)) {
          return { ok: false, code: 'NO_PERMISSION' };
        }
        if (await getChannelKeyPackage(channelId)) return { ok: false, code: 'CHANNEL_ENCRYPTED' };
        const title = normalizeMessageText((text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, TASK_TITLE_MAX);
        if (!title) return { ok: false, code: 'TEXT_EMPTY' };
        if (await cache.increment(`automation:task:${serverId}:${channelId}`, 60) > SENDS_PER_MINUTE) return { ok: false, code: 'SPAM_LIMIT' };
        const member = await Members.findOne(author, serverId);
        const user = await Users.findById(author);
        const refusal = await checkMessageContent({
          userId: author, serverId, channelId, content: title, senderPerms: perms,
          memberRoles: (member as { roles?: unknown } | null)?.roles, displayName: user?.displayName || user?.username || workflow.name,
        }, io);
        if (refusal) return { ok: false, code: 'CONTENT_REFUSED' };
        const made = await ChannelPages.createTask({ serverId, channelId }, author, { title, assigneeId: null, dueAt: null });
        if (!made.ok) return { ok: false, code: made.why === 'full' ? 'TASKS_FULL' : 'TASK_FAILED' };
        io?.to(`channel:${channelId}`).emit('channel:pages', { channelId, kind: 'task', id: made.value.id });
        return { ok: true, detail: 'add_task' };
      }
      case 'add_role':
      case 'remove_role': {
        const memberId = target.memberId;
        if (!memberId) return { ok: false, code: 'NO_MEMBER' };
        const roleId = step.roleId!;
        const role = await Roles.findByIdAndServer(roleId, serverId) as { permissions?: number } | null;
        if (!role) return { ok: false, code: 'ROLE_NOT_FOUND' };
        const perms = await resolvePermissions(author, serverId, null);
        if (!hasPermission(perms, PERMS.MANAGE_ROLES) && !hasPermission(perms, PERMS.ADMINISTRATOR)) return { ok: false, code: 'NO_PERMISSION' };
        if (!await canManageRole(author, roleId, serverId)) return { ok: false, code: 'ROLE_ABOVE_AUTHOR' };
        const server = await Servers.findById(serverId) as { ownerId?: string } | null;
        const grants = Number(role.permissions) || 0;
        if (step.action === 'add_role' && server?.ownerId !== author && !hasPermission(perms, PERMS.ADMINISTRATOR) && (grants & ~perms) !== 0) {
          return { ok: false, code: 'ROLE_ABOVE_AUTHOR' };
        }
        if (!await Members.findOne(memberId, serverId)) return { ok: false, code: 'NO_MEMBER' };
        if (memberId !== author && !await canActOn(author, memberId, serverId)) return { ok: false, code: 'MEMBER_ABOVE_AUTHOR' };
        const roles = step.action === 'add_role' ? await Members.addRole(memberId, serverId, roleId) : await Members.removeRole(memberId, serverId, roleId);
        if (!roles) return { ok: false, code: 'NO_MEMBER' };
        invalidatePerms(serverId, memberId);
        await evictSocketsWithoutChannelAccessBestEffort(io as never, serverId, null);
        io?.to(`user:${memberId}`).emit(step.action === 'add_role' ? 'role:granted' : 'role:revoked', { serverId, roleId });
        return { ok: true, detail: step.action };
      }
      case 'react': {
        const { messageId, channelId } = target;
        if (!messageId || !channelId) return { ok: false, code: 'NO_MESSAGE' };
        const perms = await resolvePermissions(author, serverId, channelId);
        if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.ADD_REACTIONS)) return { ok: false, code: 'NO_PERMISSION' };
        const emoji = step.emoji!;
        let reactions = await Messages.setReactionStateAtomic(messageId, emoji, 'system', true) as Record<string, string[]> | false | null;
        if (reactions === false) return { ok: false, code: 'NO_MESSAGE' };
        if (reactions === null) {
          const msg = await Messages.findById(messageId) as { reactions?: Record<string, string[]> } | null;
          if (!msg) return { ok: false, code: 'NO_MESSAGE' };
          reactions = { ...(msg.reactions ?? {}) };
          if (!(reactions[emoji] ?? []).includes('system')) reactions[emoji] = [...(reactions[emoji] ?? []), 'system'];
          await Messages.update(messageId, { reactions });
        }
        await invalidateChannelMessages(channelId);
        io?.to(`channel:${channelId}`).emit('message:reaction', { messageId, reactions });
        return { ok: true, detail: 'react' };
      }
    }
  };
}

export interface StartInput {
  workflow: Workflow;
  triggerType: TriggerType;
  trigger: Record<string, string>;
  memberId: string | null;
  messageId?: string | null;
  channelId?: string | null;
  test?: boolean;
  startedBy?: string | null;
}

async function settle(workflow: Workflow, runRow: Run, outcome: Outcome, claimOwner: string | null): Promise<Run['status']> {
  const now = Date.now();
  const status = outcome.status === 'waiting' ? 'waiting' : outcome.status;
  const written = await Automations.updateRun(runRow._id, {
    status, state: outcome.state, log: outcome.log,
    code: outcome.status === 'failed' ? outcome.code : null,
    resumeAt: outcome.status === 'waiting' ? outcome.resumeAt : null,
    finishedAt: outcome.status === 'waiting' ? null : now,
  }, claimOwner);
  if (!written) return status;
  // A test says what would happen; it neither counts as a failure nor clears one.
  if (!runRow.test && outcome.status !== 'waiting') {
    const { paused } = await Automations.recordOutcome(workflow._id, outcome.status === 'failed', FAILURES_TO_PAUSE, now);
    if (paused) {
      logger.warn({ event: 'automation.paused', workflowId: workflow._id, serverId: workflow.serverId }, 'Workflow paused after failures in a row');
      io?.to(`server:${workflow.serverId}`).emit('automation:paused', { workflowId: workflow._id, reason: 'FAILURES' });
    }
  }
  if (outcome.status !== 'waiting') await Automations.prune(workflow._id).catch(() => undefined);
  return status;
}

/** Starts a run now. Returns the run as it stands after its first turn, or a refusal code. */
export async function start(input: StartInput): Promise<Run | { refused: string }> {
  const { workflow } = input;
  // D10-24-08: an operator switched workflows off for everybody. Nothing starts; what is saved stays as it is.
  if (!await featureOn('automation')) return { refused: 'FEATURE_PAUSED' };
  if (!workflow.createdBy || !await mayManage(workflow.createdBy, workflow.serverId)) {
    if (!input.test) await Automations.pauseOf(workflow.serverId, workflow.createdBy ?? '', 'AUTHOR_LOST_RIGHTS').catch(() => 0);
    return { refused: 'AUTHOR_LOST_RIGHTS' };
  }
  if (!input.test && await cache.increment(`automation:runs:${workflow._id}`, 3600) > RUNS_PER_HOUR) return { refused: 'RATE_LIMITED' };
  const version = await Automations.version(workflow._id, workflow.version);
  const definition = version?.definition ?? workflow.definition;
  const member = input.memberId ? await Members.findOne(input.memberId, workflow.serverId) : null;
  const context: Run['context'] = {
    trigger: input.trigger, roles: normaliseRoles((member as { roles?: unknown } | null)?.roles),
    memberId: input.memberId, messageId: input.messageId ?? null, channelId: input.channelId ?? null,
  };
  const state = startState(definition);
  const row = await Automations.startRun({
    workflowId: workflow._id, serverId: workflow.serverId, version: workflow.version, triggerType: input.triggerType,
    test: input.test === true, state, context, startedBy: input.startedBy ?? null, startedAt: Date.now(),
  });
  const ctx: Omit<Context, 'vars'> = { trigger: context.trigger, roles: context.roles };
  const outcome = await run(compile(definition.steps), state, ctx, effectsFor(workflow, context), { test: input.test });
  const status = await settle(workflow, row, outcome, null);
  return { ...row, status, state: outcome.state, log: outcome.log, code: outcome.status === 'failed' ? outcome.code : null,
    resumeAt: outcome.status === 'waiting' ? outcome.resumeAt : null };
}

/** Each event starts the active workflows of its community that listen for it, in the background. */
async function fire(serverId: string, triggerType: TriggerType, make: (w: Workflow) => StartInput | null): Promise<void> {
  let workflows: Workflow[];
  try { workflows = await Automations.active(serverId, triggerType); } catch { return; }
  for (const workflow of workflows) {
    const input = make(workflow);
    if (!input) continue;
    if (await cache.increment(`automation:starts:${workflow._id}`, 60) > STARTS_PER_MINUTE) continue;
    void start(input).catch((err) => logger.warn({ event: 'automation.run_failed', workflowId: workflow._id, err: (err as Error).message }, 'Workflow run failed'));
  }
}

async function serverName(serverId: string): Promise<string> {
  return String(((await Servers.findById(serverId)) as { name?: string } | null)?.name ?? '');
}

/** After a person's message is stored. A system message (a workflow's too) never comes here. */
export async function onMessageCreated(m: { serverId: string; channelId: string; messageId: string; userId: string; content: string; displayName: string }): Promise<void> {
  if (!m.serverId || m.userId === 'system') return;
  const name = await serverName(m.serverId);
  await fire(m.serverId, 'message.created', (workflow) => {
    const only = workflow.definition.trigger.channelIds;
    if (only?.length && !only.includes(m.channelId)) return null;
    return {
      workflow, triggerType: 'message.created', memberId: m.userId, messageId: m.messageId, channelId: m.channelId,
      trigger: {
        'message.content': (m.content ?? '').slice(0, 2_000), 'message.id': m.messageId, 'channel.id': m.channelId,
        'member.id': m.userId, 'member.name': m.displayName ?? '', 'server.name': name, now: new Date().toISOString(),
      },
    };
  });
}

export async function onMemberJoined(m: { serverId: string; userId: string; displayName: string }): Promise<void> {
  const name = await serverName(m.serverId);
  await fire(m.serverId, 'member.joined', (workflow) => ({
    workflow, triggerType: 'member.joined', memberId: m.userId,
    trigger: { 'member.id': m.userId, 'member.name': m.displayName ?? '', 'server.name': name, now: new Date().toISOString() },
  }));
}

export async function onReactionAdded(r: { serverId: string; channelId: string; messageId: string; userId: string; emoji: string; displayName: string }): Promise<void> {
  if (r.userId === 'system') return;
  const name = await serverName(r.serverId);
  await fire(r.serverId, 'reaction.added', (workflow) => {
    const t = workflow.definition.trigger;
    if (t.channelIds?.length && !t.channelIds.includes(r.channelId)) return null;
    if (t.emoji && t.emoji !== r.emoji) return null;
    return {
      workflow, triggerType: 'reaction.added', memberId: r.userId, messageId: r.messageId, channelId: r.channelId,
      trigger: {
        'reaction.emoji': r.emoji, 'message.id': r.messageId, 'channel.id': r.channelId, 'member.id': r.userId,
        'member.name': r.displayName ?? '', 'server.name': name, now: new Date().toISOString(),
      },
    };
  });
}

/** One turn of the worker: runs whose wait is over, then scheduled workflows that are due. */
export async function tick(now = Date.now()): Promise<void> {
  // Switched off: waiting runs keep waiting, and go on where they were once it is on again.
  if (!await featureOn('automation')) return;
  const owner = `automation:${process.pid}:${uuidv4()}`;
  const waiting = await Automations.claimWaiting(now, owner, LEASE_MS, 25);
  for (const r of waiting) {
    try {
      const workflow = await Automations.get(r.workflowId, r.serverId);
      if (!workflow || workflow.paused || !workflow.createdBy || !await mayManage(workflow.createdBy, workflow.serverId)) {
        await Automations.updateRun(r._id, { status: 'cancelled', state: r.state, log: [{ stepId: '-', kind: 'stop', ok: false, detail: workflow?.paused ? 'PAUSED' : 'AUTHOR_LOST_RIGHTS' }], finishedAt: now }, owner);
        continue;
      }
      // The version the run started with, even if the workflow was saved again since.
      const version = await Automations.version(r.workflowId, r.version);
      if (!version) {
        await Automations.updateRun(r._id, { status: 'failed', state: r.state, log: [], code: 'VERSION_GONE', finishedAt: now }, owner);
        continue;
      }
      const outcome = await run(compile(version.definition.steps), r.state, { trigger: r.context.trigger, roles: r.context.roles }, effectsFor(workflow, r.context), { now });
      await settle(workflow, r, outcome, owner);
    } catch (err) {
      // Left claimed: the lease ends and another turn takes it again from where it was last written. An action of
      // the failed turn can then happen once more; a repeated message is stopped by the same-text guard.
      logger.warn({ event: 'automation.resume_failed', runId: r._id, err: (err as Error).message }, 'Workflow run could not resume');
    }
  }
  const due = await Automations.dueSchedules(now);
  for (const workflow of due) {
    const next = nextScheduled(workflow.definition.trigger, Math.max(now, workflow.nextRunAt ?? now));
    if (!await Automations.claimSchedule(workflow._id, workflow.nextRunAt!, next)) continue;
    void start({
      workflow, triggerType: 'schedule', memberId: null,
      trigger: { 'server.name': await serverName(workflow.serverId), now: new Date(now).toISOString() },
    }).catch((err) => logger.warn({ event: 'automation.schedule_failed', workflowId: workflow._id, err: (err as Error).message }, 'Scheduled workflow failed'));
  }
}

export function startAutomationJob(server: SocketServer | null): void {
  if (timer) return;
  io = server;
  timer = setInterval(() => { tick().catch((err) => logger.error({ event: 'automation.tick_failed', err: (err as Error).message }, 'Automation worker turn failed')); }, TICK_MS);
  timer.unref?.();
  logger.info('   ✅ Automation Job (15s interval)');
}

export function stopAutomationJob(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/** For tests: the socket server effects emit to. */
export function setAutomationIo(server: SocketServer | null): void { io = server; }
