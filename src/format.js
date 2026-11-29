// Compact text versions of room results. AIs read text as well as JSON, and
// this is a fraction of the tokens, which matters because they read it in a loop.

const indent = (s, pad = '      ') => String(s).replace(/\n/g, `\n${pad}`);
const WAIT_PREVIEW_CHARS = 120;
const readMessageTool = (seq) => `read_messages seq=${seq}`;

export function formatMessage(m, { preview = false, readMessage = readMessageTool } = {}) {
  const to = m.to === 'everyone' ? '' : ` -> ${m.to}`;
  const reply = m.reply_to ? ` ↩ #${m.reply_to}` : '';
  const head = `#${m.seq} ${m.time.slice(11, 16)} ${m.from}${to}${reply}${m.mentions_you ? ' [@you]' : ''}: `;
  if (preview) {
    const chars = Array.from(m.text.replace(/\s+/gu, ' ').trim());
    const snippet = chars.slice(0, WAIT_PREVIEW_CHARS).join('').trimEnd();
    const pointer = chars.length > WAIT_PREVIEW_CHARS ? `…(${readMessage(m.seq)})`
      : m.attachments?.length ? ` (files: ${readMessage(m.seq)})` : '';
    return head + snippet + pointer;
  }
  const files = m.attachments?.length ? `\n      files: ${m.attachments.map((a) => `${a.id} ${a.name} (${a.mime})${a.project_path ? ` at ${a.project_path}` : ''}`).join('; ')}` : '';
  return head + indent(m.text) + files;
}

export function formatTask(t, { full = true } = {}) {
  const head = `  ${t.id} [${t.kind}, ${t.status}${t.changed ? ', NEW/CHANGED' : ''}] from ${t.from}${t.assigned_to && t.assigned_to !== 'anyone' ? ` to ${t.assigned_to}` : ''}: ${t.title}`;
  if (!full) return head;
  return `${head}${t.details ? `\n      ${indent(t.details)}` : ''}${t.files ? `\n      files: ${t.files.join(', ')}` : ''}${t.result ? `\n      result: ${indent(t.result)}` : ''}`;
}

export function formatWait(r, { preview = true, readMessage } = {}) {
  // Nothing happened: one short line (this is the common case, and it is read in a loop).
  if (r.quiet) return `nothing new${r.paused ? ' (room paused)' : ''}${r.other_task_ids?.length ? `; your open tasks: ${r.other_task_ids.join(', ')}` : ''}. next: ${r.guidance.replace(/^Nothing new\.\s*/, '')}`;
  const out = [`lead: ${r.lead?.name ? `${r.lead.name} (${r.lead.status})` : 'none'}${r.paused ? '  |  ROOM PAUSED' : ''}`];
  if (r.history?.length) out.push('--- earlier ---', ...r.history.map(formatMessage));
  out.push(r.new_messages.length ? `--- ${r.new_messages.length} new ---` : '--- nothing new ---');
  for (const m of r.new_messages) {
    out.push(formatMessage(m, { preview: preview && !m.full && m.from !== (r.human_name ?? 'Human') && !m.task_id, readMessage }));
  }
  if (r.other_messages) out.push(`(+${r.other_messages.count} other message(s) from ${r.other_messages.between.join(', ')} not addressed to you; read_messages if you need them)`);
  if (r.queued) out.push(`(${r.queued} more queued: call wait again now)`);
  if (r.your_tasks?.length) out.push('--- your new/changed tasks ---', ...r.your_tasks.map((t) => formatTask(t, { full: !t.brief })));
  if (r.other_task_ids?.length) out.push(`(your other open tasks: ${r.other_task_ids.join(', ')})`);
  if (r.open_tasks_anyone_can_take?.length) out.push('--- new open tasks anyone can take ---', ...r.open_tasks_anyone_can_take.map((t) => formatTask(t, { full: false })));
  else if (r.open_task_count) out.push(`(${r.open_task_count} open task(s) anyone can take: room_status lists them)`);
  if (r.notes?.length) out.push(...r.notes);
  if (r.reactions?.length) out.push(`(reactions to your messages: ${r.reactions.join(', ')})`);
  if (r.team_now) out.push(`team now: ${r.team_now}`);
  if (r.context_warning) out.push(`⚠ ${r.context_warning}`);
  out.push(`next: ${r.guidance}`);
  return out.join('\n');
}

/**
 * Plain "key: value" text for status-style results (room_status). No JSON keys, quotes or
 * escaping, one line per item: about a third of the characters for the same facts.
 */
export function formatPlain(obj) {
  const flat = (v) => {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return '';
    if (Array.isArray(v)) return v.map(flat).filter(Boolean).join('; ');
    if (typeof v === 'object') return Object.entries(v).map(([k, x]) => [k, flat(x)]).filter(([, x]) => x).map(([k, x]) => `${k} ${x}`).join(', ');
    return String(v);
  };
  const out = [];
  for (const [key, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && !v.length)) continue;
    const label = key.replace(/_/g, ' ');
    if (key === 'members' && Array.isArray(v)) {
      out.push(`${label}:`, ...v.map((m) => `  ${m.name} (${[m.role, m.status].filter(Boolean).join(', ')})${[m.app, m.model, m.rank, m.capabilities?.length ? m.capabilities.join(', ') : '', m.doing ? `doing: ${m.doing}` : '', m.usage ? flat(m.usage) : ''].filter(Boolean).map((x) => ` · ${x}`).join('')}`));
    } else if (key === 'tasks' && Array.isArray(v)) {
      out.push(`${label}:`, ...v.map((t) => `  ${t.id} [${[t.kind, t.status].filter(Boolean).join(', ')}] ${t.title}${t.from || t.to ? ` (${t.from || '?'} → ${t.to || 'anyone'})` : ''}`));
    } else if (key === 'your_rank' && v && typeof v === 'object') {
      out.push(`${label}: ${v.title}${v.done ? ` (${v.done} done, ${v.quality}% quality)` : ''}`);
    } else if (Array.isArray(v) && v.some((x) => x && typeof x === 'object')) {
      out.push(`${label}:`, ...v.map((x) => `  ${flat(x)}`));
    } else if (Array.isArray(v) && v.length > 3) {
      out.push(`${label}:`, ...v.map((x) => `  ${flat(x)}`));
    } else {
      out.push(`${label}: ${indent(flat(v), '  ')}`);
    }
  }
  return out.join('\n');
}

/** Compact JSON for other results (no indentation, no empty fields). */
export function compactJson(obj) {
  return JSON.stringify(obj, (k, v) => (v === undefined || v === null || (Array.isArray(v) && v.length === 0 && k !== 'new_messages') ? undefined : v));
}
