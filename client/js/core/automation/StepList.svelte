<script lang="ts">
  // A list of steps of a workflow, each a block; a condition holds two lists of its own (then / otherwise).
  import { t } from '../i18n/reactive.svelte.ts';
  import Self from './StepList.svelte';
  import { blankStep, minutesOf, move, msOfMinutes, MAX_DEPTH, OPERATORS, ACTIONS, type Step } from './workflow-model';

  interface Row { _id: string; name?: string }
  /** `here`: the trigger has a channel of its own, so a step may answer in it (a bot, D10-20-01). */
  interface Props { steps: Step[]; depth?: number; channels: Row[]; roles: Row[]; label: string; here?: boolean }
  let { steps = $bindable(), depth = 1, channels, roles, label, here = false }: Props = $props();

  function add(type: Step['type']): void { steps = [...steps, blankStep(type)]; }
  function remove(i: number): void { steps = steps.filter((_, j) => j !== i); }
  function actionName(a: string): string {
    switch (a) {
      case 'send_message': return t('wf_act_send');
      case 'add_role': return t('wf_act_add_role');
      case 'remove_role': return t('wf_act_remove_role');
      case 'react': return t('wf_act_react');
      case 'add_task': return t('wf_act_add_task', 'Kanala görev ekle');
      default: return t('wf_act_log');
    }
  }
  function opName(o: string): string {
    switch (o) {
      case 'contains': return t('wf_op_contains');
      case 'contains_any': return t('wf_op_contains_any');
      case 'starts_with': return t('wf_op_starts');
      case 'equals': return t('wf_op_equals');
      case 'not_equals': return t('wf_op_not_equals');
      case 'greater': return t('wf_op_greater');
      case 'less': return t('wf_op_less');
      case 'has_role': return t('wf_op_has_role');
      default: return t('wf_op_empty');
    }
  }
</script>

<ol class="steps" aria-label={label}>
  {#each steps as step, i (step.id)}
    <li class="block {step.type}">
      <div class="head">
        <strong>{step.type === 'action' ? t('wf_step_action') : step.type === 'condition' ? t('wf_step_if') : step.type === 'set' ? t('wf_step_set') : step.type === 'delay' ? t('wf_step_wait') : t('wf_step_stop')}</strong>
        <span class="tools">
          <button type="button" aria-label={t('wf_up')} disabled={i === 0} onclick={() => (steps = move(steps, i, -1))}>↑</button>
          <button type="button" aria-label={t('wf_down')} disabled={i === steps.length - 1} onclick={() => (steps = move(steps, i, 1))}>↓</button>
          <button type="button" class="danger" aria-label={t('delete')} onclick={() => remove(i)}>×</button>
        </span>
      </div>
      {#if step.type === 'action'}
        <div class="fields">
          <select bind:value={step.action} aria-label={t('wf_step_action')}>{#each ACTIONS as a}<option value={a}>{actionName(a)}</option>{/each}</select>
          {#if step.action === 'send_message' || step.action === 'add_task'}
            <select bind:value={step.channelId} aria-label={t('channel')}><option value="">{t('wf_pick_channel')}</option>{#if here || step.channelId === 'here'}<option value="here">{t('wf_here_channel', 'Mesajın yazıldığı kanal')}</option>{/if}{#each channels as c (c._id)}<option value={c._id}>#{c.name ?? c._id}</option>{/each}</select>
          {/if}
          {#if step.action === 'send_message' || step.action === 'log'}
            <textarea bind:value={step.text} maxlength="2000" rows="2" aria-label={t('message')} placeholder={t('wf_text_hint')}></textarea>
          {:else if step.action === 'add_task'}
            <input bind:value={step.text} maxlength="300" aria-label={t('wf_task_title', 'Görevin adı')} placeholder={t('wf_text_hint')} />
          {:else if step.action === 'add_role' || step.action === 'remove_role'}
            <select bind:value={step.roleId} aria-label={t('roles')}><option value="">{t('wf_pick_role')}</option>{#each roles as r (r._id)}<option value={r._id}>{r.name ?? r._id}</option>{/each}</select>
          {:else if step.action === 'react'}
            <input bind:value={step.emoji} maxlength="32" aria-label={t('emoji')} placeholder="👍" />
          {/if}
        </div>
      {:else if step.type === 'condition'}
        <div class="fields">
          <input bind:value={step.left} maxlength="500" aria-label={t('wf_cond_left')} />
          <select bind:value={step.op} aria-label={t('wf_cond_op')}>{#each OPERATORS as o}<option value={o}>{opName(o)}</option>{/each}</select>
          {#if step.op === 'has_role'}
            <select bind:value={step.right} aria-label={t('roles')}><option value="">{t('wf_pick_role')}</option>{#each roles as r (r._id)}<option value={r._id}>{r.name ?? r._id}</option>{/each}</select>
          {:else if step.op !== 'is_empty'}
            <input bind:value={step.right} maxlength="500" aria-label={t('wf_cond_right')} />
          {/if}
        </div>
        <div class="branch"><span>{t('wf_then')}</span><Self bind:steps={step.then} depth={depth + 1} {channels} {roles} {here} label={t('wf_then')} /></div>
        <div class="branch"><span>{t('wf_else')}</span><Self bind:steps={step.else} depth={depth + 1} {channels} {roles} {here} label={t('wf_else')} /></div>
      {:else if step.type === 'set'}
        <div class="fields">
          <input bind:value={step.name} maxlength="24" pattern="[a-z][a-z0-9_]*" aria-label={t('wf_var_name')} />
          <input bind:value={step.value} maxlength="500" aria-label={t('wf_var_value')} />
        </div>
      {:else if step.type === 'delay'}
        <label class="fields">{t('wf_minutes')}<input type="number" min="1" max="1440" value={minutesOf(step.ms)} oninput={(e) => { if (step.type === 'delay') step.ms = msOfMinutes(Number((e.currentTarget as HTMLInputElement).value)); }} /></label>
      {/if}
    </li>
  {/each}
</ol>
<div class="add" role="group" aria-label={t('wf_add')}>
  <button type="button" onclick={() => add('action')}>+ {t('wf_step_action')}</button>
  {#if depth < MAX_DEPTH}<button type="button" onclick={() => add('condition')}>+ {t('wf_step_if')}</button>{/if}
  <button type="button" onclick={() => add('set')}>+ {t('wf_step_set')}</button>
  <button type="button" onclick={() => add('delay')}>+ {t('wf_step_wait')}</button>
  <button type="button" onclick={() => add('stop')}>+ {t('wf_step_stop')}</button>
</div>

<style>
  .steps{list-style:none;margin:0;padding:0;display:grid;gap:6px}
  .block{border:1px solid var(--border-subtle);border-left:3px solid var(--brand);border-radius:var(--radius-control);padding:7px 9px;background:var(--surface-2);display:grid;gap:6px}
  .block.condition{border-left-color:var(--warning)}.block.delay{border-left-color:var(--text-muted)}.block.stop{border-left-color:var(--danger)}.block.set{border-left-color:var(--success)}
  .head{display:flex;justify-content:space-between;align-items:center;gap:6px}.tools{display:flex;gap:4px}
  .fields{display:flex;flex-wrap:wrap;gap:6px;align-items:center;color:var(--text-2);font-size:var(--type-caption)}
  .fields>*{flex:1 1 150px}.fields textarea{flex-basis:100%}
  .branch{display:grid;gap:4px;padding-left:12px;border-left:1px dashed var(--border-subtle)}.branch>span{color:var(--text-muted);font-size:var(--type-caption)}
  .add{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px}
  input,select,textarea,button{min-height:32px;border:1px solid var(--border-subtle);border-radius:var(--radius-control);background:var(--surface-1);color:var(--text-primary);padding:4px 8px;font:inherit}
  button{cursor:pointer}button:disabled{opacity:.45;cursor:not-allowed}.danger{color:var(--danger)}
  button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
</style>
