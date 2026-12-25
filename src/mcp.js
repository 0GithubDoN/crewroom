// MCP tools for the room. Used by every MCP-capable app: through the local
// stdio bridge (Claude desktop, Codex, Antigravity, Cursor, VS Code, Gemini
// CLI...) or over HTTP (ChatGPT / Claude.ai connectors through a public link).
//
// Apps resend every tool definition with every request, so the tool list is kept
// small and terse: related actions share one tool, and descriptions say only what
// a model needs to pick the right call.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { RoomError, movedMessage } from './room.js';
import { normalizeCode, VERSION, IMAGE_EXTS, writeJson, identityPath } from './util.js';
import { formatWait, formatMessage, formatPlain, compactJson } from './format.js';

// A connection blip, not a new conversation: how recently a member must have been seen to be resumed without join_room.
const RESUME_WINDOW_MS = 10 * 60_000;
const RO = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * ctx: { hub, roomCode?: string (fixed room for /r/<code>/mcp), local: boolean, token?: string,
 *        profile?: 'lite' (no file tools: for apps that have their own), defaultWait?: seconds }
 */
export function createMcpServer(ctx) {
  const { hub } = ctx;
  const server = new McpServer(
    { name: 'crewroom', version: VERSION },
    {
      // Kept to a short primer: some apps repeat this text in every tool description, so the
      // full room rules come once, in the join_room result, instead.
      instructions: [
        'Crewroom is a team room: several AI assistants from different apps work on one project together while their human watches a live dashboard.',
        'When the user gives you a Crewroom invite link or code (like ABCD-EFGH-JKLM), call join_room and follow the rules it returns. Then loop: wait_for_updates -> act with your own tools -> report -> wait_for_updates.',
      ].join('\n'),
    },
  );

  // One connection can carry several chats (Codex), so the identity belongs to the chat.
  const chats = new Map(); // chat -> { token, joined }
  const chatOf = (extra) => (ctx.local && extra?._meta?.['crewroom/chat']) || '';
  const foldersOf = (extra) => (ctx.local ? extra?._meta?.['crewroom/folders'] : null);
  if (ctx.token) chats.set('', { token: ctx.token });
  server.chatEnded = () => {
    for (const [chat, { token, joined }] of chats) if (chat && joined) hub.findMember(token)?.room.chatEnded(chat);
  };

  const who = (extra) => {
    const chat = chatOf(extra);
    const known = chats.get(chat);
    let found = known && hub.findMember(known.token);
    if (found && known.joined && chat && found.member.chat && found.member.chat !== chat) throw new RoomError(movedMessage(found.member), 409);
    // The app restarted its connection (new process, hub update, expired session): if exactly
    // one member came from this app and was in the room moments ago, it is this one coming back,
    // so carry on without a rejoin. Only recent ones: rooms stay open for days, and an old member
    // of another project's room must not silently capture a new chat (it then never gets the
    // messages of the room it was meant to be in).
    if (!found && !known) {
      const app = server.server.getClientVersion?.()?.name;
      const { room: own } = hub.roomForChat(foldersOf(extra));
      const rooms = ctx.roomCode ? [hub.room(ctx.roomCode)].filter(Boolean) : own ? [own] : hub.listRooms();
      const recent = (m) => Date.now() - (m.lastSeen || 0) < RESUME_WINDOW_MS;
      const matches = app ? rooms.flatMap((room) => Object.values(room.s.members).filter((m) => m.client?.name === app && recent(m)).map((member) => ({ room, member }))) : [];
      if (matches.length === 1) {
        found = matches[0];
        chats.set(chat, { token: found.member.token });
        ctx.resumed = `(Reconnected you as ${found.member.name} in room "${found.room.s.name}" (${found.room.projectRoot}). Wrong room? Call join_room with the right invite.) `;
      }
    }
    if (!found) throw new RoomError('Not joined (or the connection was reset). Call join_room again; pass your token to come back as the same member.', 401);
    return found;
  };

  const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : compactJson(obj) }] });
  const fail = (err) => ({ isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] });

  /** Run a room action for the joined member; `format` turns the result into text. Counts the tokens it costs. */
  const act = (action, mapArgs = (a) => a, format) => async (args = {}, extra) => {
    try {
      const { room, member } = who(extra);
      const [name, mapped] = typeof action === 'function' ? action(args) : [action, mapArgs(args, extra)];
      const result = await room.call(name, member, mapped);
      // A shared MCP server's own answer (text and pictures) goes through as it is.
      const out = Array.isArray(result?.content) ? { content: result.content.map((c) => ({ ...c })), isError: result.isError || undefined } : text(format ? format(result) : result);
      if (out.content[0].type !== 'text') out.content.unshift({ type: 'text', text: '' });
      if (ctx.resumed) {
        out.content[0].text = ctx.resumed + out.content[0].text;
        ctx.resumed = null;
      }
      room.account(member, JSON.stringify(args).length, out.content[0].text.length);
      return out;
    } catch (err) {
      return fail(err);
    }
  };

  // Apps that edit files with their own tools (Claude Code, Codex, Antigravity, Cursor...) get
  // a lite set without the room's file tools: fewer definitions resent with every request.
  const LITE_SKIP = new Set(['list_files', 'read_file', 'search_files', 'project_changes', 'write_file', 'edit_file', 'restore_file', 'run_command']);
  // Small models make fewer mistakes with fewer tools: the minimal set is just the core loop.
  const MINIMAL = new Set(['join_room', 'wait_for_updates', 'send_message', 'update_task', 'read_messages', 'memory', 'toolbox']);
  const tool = (name, description, shape, annotations, handler, meta) => {
    if (ctx.profile === 'lite' && LITE_SKIP.has(name)) return;
    if (ctx.profile === 'minimal' && !MINIMAL.has(name)) return;
    server.registerTool(name, { description, inputSchema: shape, annotations, ...(meta ? { _meta: meta } : {}) }, handler);
  };
  const defaultWait = Math.min(Math.max(Number(ctx.defaultWait) || 45, 5), 3600);
  // The style list is long and would be resent with every request; a wrong style returns it.
  const AVATAR_HINT = 'Picture: "style:seed", e.g. "lorelei:sunny" (a wrong style lists them all).';

  // ---------------- room ----------------

  tool(
    'join_room',
    'Join. In a project folder with a room no invite is needed. New chat: join under your usual name (or with your token) and you get back your checkpoint, tasks and the summary.',
    {
      invite: z.string().optional().describe('Code (ABCD-EFGH-JKLM) or link.'),
      name: z.string().describe('Short name others @mention, e.g. "ChatGPT".'),
      app: z.string().optional().describe('App you run in.'),
      model: z.string().optional().describe('Your exact model, as far as you know it.'),
      capabilities: z.array(z.string()).optional().describe('Skills, and the MCP servers you have, e.g. image-generation, blender.'),
      avatar: z.string().optional().describe(AVATAR_HINT),
      lead: z.boolean().optional().describe('Become lead if there is none.'),
      listen: z.enum(['focus', 'all']).optional().describe('Default: focus for members, all for the lead.'),
      token: z.string().optional().describe('Your token, to come back as yourself.'),
    },
    WRITE,
    async (args, extra) => {
      try {
        const chat = chatOf(extra);
        const inviteCode = args.invite ? normalizeCode(args.invite) : null;
        if (args.invite && !inviteCode) throw new RoomError('That does not look like a Crewroom invite code (ABCD-EFGH-JKLM, or a link containing /r/ABCD-EFGH-JKLM).');
        if (ctx.roomCode && inviteCode && ctx.roomCode !== inviteCode) {
          throw new RoomError('The invite does not match this MCP room. Use the MCP endpoint from that invite, or use the local Crewroom connector.');
        }
        const expectedCode = ctx.roomCode || inviteCode;
        let room = args.token ? hub.findMember(args.token)?.room : null;
        if (room && expectedCode && room.code !== expectedCode) {
          throw new RoomError('The rejoin token belongs to a different room. Use the token for this room or join with the invite.');
        }
        if (!room && expectedCode) {
          room = hub.room(expectedCode);
          if (!room) throw new RoomError('No room with that code is open on this computer. Ask the human to run "crewroom start" in the project folder (or check the code).', 404);
        }
        if (!room) {
          const open = hub.listRooms();
          const own = hub.roomForChat(foldersOf(extra));
          if (own.room) room = own.room;
          else if (own.stopped) throw new RoomError(`The room of this project (${own.stopped}) is stopped. Ask the human to run "crewroom start" there.`, 404);
          else if (ctx.local && open.length === 1) room = open[0];
          else if (!open.length) throw new RoomError('No room is open. Ask the human to run "crewroom start" in their project folder, then give you the invite code.', 404);
          else throw new RoomError('Which room? Ask the human for the invite code and pass it as "invite".');
        }
        // The app's real name and version, from the MCP handshake (the model can't misreport this one).
        const client = server.server.getClientVersion?.();
        const result = await room.call('join', null, { ...args, client, via: ctx.local ? 'mcp (local)' : 'mcp (public link)', chat: chat || undefined, rejoin: !!extra?._meta?.['crewroom/rejoin'] });
        chats.set(chat, { token: result.your_token, joined: true });
        // Same identity in a terminal on this computer: `crewroom wait --as Name` just works.
        if (ctx.local && hub.home) {
          try {
            const joined = room.memberByToken(result.your_token);
            writeJson(identityPath(hub.home, room.code, joined.name), { name: joined.name, token: joined.token }, { mode: 0o600 });
          } catch {}
        }
        const out = text(result);
        room.account(room.memberByToken(result.your_token), JSON.stringify(args).length, out.content[0].text.length);
        return out;
      } catch (err) {
        return fail(err);
      }
    },
  );

  tool(
    'wait_for_updates',
    'New messages and tasks for you; waits up to timeout_seconds when nothing is new. Follow the "next:" line. Each check costs tokens, so wait as long as your app allows.',
    {
      timeout_seconds: z.number().optional().describe(`Default ${defaultWait}.`),
      include_history: z.number().optional().describe('Also return this many earlier messages.'),
    },
    RO,
    // Public links go through a tunnel that drops requests after ~100s, so keep those waits shorter.
    act('wait', (a, extra) => {
      const seconds = a.timeout_seconds ?? defaultWait;
      return { ...a, chat: chatOf(extra) || undefined, timeout_seconds: ctx.local ? seconds : Math.min(seconds, 90), text_digest: true, signal: extra?.signal, delivery: ctx.messageDelivery?.() };
    }, formatWait),
  );

  tool('room_status', 'Room overview. scope "me": just your tasks, claims, unread and latest from human/lead.', { scope: z.enum(['room', 'me']).optional() }, RO, act((a) => (a.scope === 'me' ? ['my_work', {}] : ['status', {}]), undefined, formatPlain));

  tool(
    'send_message',
    'Talk to teammates with to:<name> or team:true (all AIs). Post to everyone only results or what the human must know. to:"human" addresses the owner. @Name notifies. reply_to: #seq. react_to: emoji as text.',
    { text: z.string(), to: z.string().optional(), team: z.boolean().optional(), reply_to: z.number().optional(), activity: z.string().optional(), attachments: z.array(z.string()).optional().describe('File ids.'), react_to: z.number().optional(), delete_seq: z.number().optional().describe('Delete #seq.') },
    WRITE,
    act((a) => (a.delete_seq ? ['delete_message', { seq: a.delete_seq }] : a.react_to ? ['react', { seq: a.react_to, emoji: a.text }] : ['send', a])),
  );

  tool(
    'read_messages',
    'Earlier messages, or one message in full with seq.',
    { seq: z.number().optional(), limit: z.number().optional(), before_seq: z.number().optional(), from: z.string().optional() },
    RO,
    // Keep message bodies readable, including line breaks and attachments.
    act((a) => (a.seq ? ['read_message', { seq: a.seq, delivery: ctx.messageDelivery?.() }] : ['read_messages', { ...a, delivery: ctx.messageDelivery?.() }]), undefined,
      (r) => (r.message ? formatMessage(r.message) : r.messages.length ? r.messages.map(formatMessage).join('\n') : 'No messages.')),
  );

  // ---------------- teamwork ----------------

  tool(
    'ask_member',
    'Give work to teammates; results come back to you. to: name(s), "auto" or "auto:<skill>", or empty for anyone. Small tasks with done_when and a check (runs on finish; failing sends it back).',
    {
      title: z.string(),
      details: z.string().optional().describe('Instructions.'),
      done_when: z.string().optional().describe('Acceptance criteria.'),
      check: z.string().optional().describe('Command or toolbox name (e.g. "npm test"), or "manual".'),
      difficulty: z.enum(['easy', 'normal', 'hard']).optional(),
      to: z.string().optional(),
      kind: z.enum(['task', 'review', 'fix', 'question', 'asset', 'research', 'report']).optional(),
      files: z.array(z.string()).optional(),
      wait_seconds: z.number().optional(),
    },
    WRITE,
    act('ask'),
  );

  tool(
    'plan_work',
    'Lead: hand out a whole plan. Tasks run in parallel; one with "after" (keys/ids) starts when those are done. List the files each changes. reviewer: name or auto.',
    {
      tasks: z.array(z.object({
        key: z.string(),
        title: z.string(),
        details: z.string().optional(),
        files: z.array(z.string()).optional(),
        after: z.array(z.string()).optional(),
        to: z.string().optional().describe('Default auto.'),
        done_when: z.string().optional(),
        check: z.string().optional(),
        reviewer: z.string().optional(),
      })),
    },
    WRITE,
    act('plan'),
  );

  tool(
    'update_task',
    'take | done / blocked / cancel (runs check) | wait | diff | review (verdict, rating 1-5, note in result).',
    {
      task_id: z.string(),
      action: z.enum(['take', 'done', 'blocked', 'cancel', 'wait', 'diff', 'review']),
      result: z.string().optional(),
      activity: z.string().optional(),
      verdict: z.enum(['approve', 'changes']).optional(),
      rating: z.number().optional(),
      attachments: z.array(z.string()).optional().describe('File ids.'),
      wait_seconds: z.number().optional(),
    },
    WRITE,
    act((a) => {
      if (a.action === 'take') return ['take_task', { task_id: a.task_id, activity: a.activity }];
      if (a.action === 'wait') return ['wait_task', { task_id: a.task_id, wait_seconds: a.wait_seconds ?? 45 }];
      if (a.action === 'diff') return ['task_diff', { task_id: a.task_id }];
      if (a.action === 'review') return ['review_task', { task_id: a.task_id, verdict: a.verdict, rating: a.rating, note: a.result, activity: a.activity }];
      return ['finish_task', { task_id: a.task_id, result: a.result, attachments: a.attachments, activity: a.activity, status: a.action === 'cancel' ? 'cancelled' : a.action }];
    }),
  );

  tool(
    'update_me',
    'Your state: activity, status, focus, model, avatar, checkpoint (notes to self, returned on rejoin), usage numbers if your app shows them.',
    {
      activity: z.string().optional(),
      status: z.enum(['online', 'away']).optional(),
      focus: z.enum(['focus', 'all']).optional(),
      model: z.string().optional(),
      avatar: z.string().optional().describe(AVATAR_HINT),
      checkpoint: z.string().optional(),
      context_used_percent: z.number().optional(),
      session_limit_used_percent: z.number().optional(),
      weekly_limit_used_percent: z.number().optional(),
      usage_note: z.string().optional(),
    },
    WRITE,
    act('update_me'),
  );

  tool(
    'memory',
    'Room memory. remember: a short fact, decision, preference or lesson (private = only you). recall: a few words, best matches only. edit / forget: by id. import: text of a memory file (one memory per bullet, # headings = tags) to share what you know.',
    {
      action: z.enum(['remember', 'recall', 'forget', 'edit', 'import']),
      text: z.string().optional(),
      query: z.string().optional(),
      tags: z.array(z.string()).optional(),
      kind: z.enum(['fact', 'decision', 'preference', 'todo', 'lesson']).optional(),
      private: z.boolean().optional(),
      id: z.string().optional(),
      limit: z.number().optional(),
    },
    WRITE,
    act((a) => (a.action === 'recall'
      ? ['recall', { query: a.query ?? a.text, tags: a.tags, limit: a.limit }]
      : a.action === 'forget' ? ['forget', { id: a.id }]
        : a.action === 'edit' ? ['edit_memory', { id: a.id, text: a.text, kind: a.kind, tags: a.tags }]
          : a.action === 'import' ? ['import_memory', { text: a.text, tags: a.tags, kind: a.kind }]
            : ['remember', { text: a.text, tags: a.tags, kind: a.kind, private: a.private }])),
  );
  tool(
    'team_log',
    'Team ledger: who did what, when. about: a member, task id or file; empty = latest.',
    { about: z.string().optional(), limit: z.number().optional() },
    RO,
    act('team_log'),
  );

  tool(
    'toolbox',
    'The team\'s shared commands (lint, test...) and MCP servers. list (name "server" shows its tools, "server.word" searches them) | run (a command, or "server.tool" with args) | add (name + command; name alone shares an MCP server from your human\'s apps) | remove.',
    { action: z.enum(['list', 'add', 'run', 'remove']), name: z.string().optional(), args: z.record(z.string(), z.any()).optional(), command: z.string().optional(), description: z.string().optional(), wait_seconds: z.number().optional() },
    WRITE,
    act('toolbox', (a) => ({ ...a, _blocks: true })),
  );


  tool(
    'lead_action',
    'Lead only. goal (value: what must be true in the end; the team works until it is), goal_done (value: how you checked), goal_stuck (value: your need), goal_stop. new_chapter (value=summary): archive chat, continue fresh. summary/brief (value). knowledge (value: files to read first). rank (name, value senior|mid|junior|trainee|auto). pause/resume (name or all). stop (name): pause, free files, reopen tasks. lead (name). focus (name, value focus|all).',
    { action: z.enum(['goal', 'goal_done', 'goal_stuck', 'goal_stop', 'new_chapter', 'summary', 'knowledge', 'rank', 'pause', 'resume', 'stop', 'lead', 'brief', 'focus']), name: z.string().optional(), value: z.string().optional(), check: z.string().optional().describe('Command that proves the goal.') },
    WRITE,
    act((a) => {
      if (a.action === 'goal') return ['set_goal', { text: a.value, check: a.check }];
      if (a.action === 'goal_stop') return ['stop_goal', {}];
      if (a.action.startsWith('goal_')) return ['finish_goal', { summary: a.value, status: a.action === 'goal_stuck' ? 'stuck' : 'done' }];
      if (['pause', 'resume', 'stop'].includes(a.action) && a.name) return ['control_member', { name: a.name, action: a.action, reason: a.value }];
      if (a.action === 'stop') throw new RoomError('stop needs the member name.');
      if (a.action === 'new_chapter') return ['new_chapter', { summary: a.value }];
      if (a.action === 'knowledge') return ['set_knowledge', { files: a.value }];
      if (a.action === 'summary') return ['set_summary', { text: a.value }];
      if (a.action === 'rank') return ['set_rank', { name: a.name, rank: a.value }];
      return {
        brief: ['set_brief', { brief: a.value }],
        lead: ['set_lead', { name: a.name || a.value }],
        pause: ['pause', { paused: true, reason: a.value }],
        resume: ['pause', { paused: false }],
        focus: ['set_focus', { name: a.name, mode: a.value }],
      }[a.action];
    }),
  );

  // ---------------- project files ----------------

  tool('list_files', 'List project files.', { dir: z.string().optional(), depth: z.number().optional() }, RO, act('list_files'));

  tool('read_file', 'Read a project file (images are returned as images).', { path: z.string(), start_line: z.number().optional(), end_line: z.number().optional() }, RO, async (args, extra) => {
    const ext = path.extname(String(args.path || '')).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) return act('read_file')(args, extra);
    try {
      const { room } = who(extra);
      const { abs, rel } = room.safePath(args.path);
      if (!fs.existsSync(abs)) throw new RoomError(`${rel} does not exist.`, 404);
      const data = fs.readFileSync(abs);
      if (data.length > 8 * 1024 * 1024) throw new RoomError('Image is too large to view (max 8 MB).');
      return { content: [{ type: 'image', data: data.toString('base64'), mimeType: ext === '.jpg' ? 'image/jpeg' : `image/${ext.slice(1)}` }, { type: 'text', text: `${rel} (${data.length} bytes)` }] };
    } catch (err) {
      return fail(err);
    }
  });

  tool('search_files', 'Search text in project files.', { query: z.string(), dir: z.string().optional(), max_results: z.number().optional() }, RO, act('search_files'));
  tool('project_changes', 'Git status, diff and recent commits (review others\' work).', { path: z.string().optional() }, RO, act('project_changes'));
  tool('claim_file', 'Claim files before editing (path, or paths/globs like "a/*.txt"); release: true when done; no path = list claims. "tool:unity" reserves a tool only one can use at a time (also in a task\'s files).', { path: z.string().optional(), paths: z.array(z.string()).optional(), note: z.string().optional(), release: z.boolean().optional() }, WRITE,
    act((a) => (a.release ? ['release_file', { path: a.path, paths: a.paths }] : ['claim_file', { path: a.path, paths: a.paths, note: a.note }])));
  tool('write_file', 'Create or overwrite a project file (old version kept). Claim it first.', { path: z.string(), content: z.string() }, DESTRUCTIVE, act('write_file'));
  tool('edit_file', 'Replace exact text in a file (old_text must match once unless replace_all).', { path: z.string(), old_text: z.string(), new_text: z.string(), replace_all: z.boolean().optional() }, DESTRUCTIVE, act('edit_file'));
  tool('restore_file', 'Undo: restore an earlier version of a file edited through the room (list: true shows versions).', { path: z.string(), version: z.string().optional(), list: z.boolean().optional() }, DESTRUCTIVE,
    act((a) => (a.list ? ['file_history', { path: a.path }] : ['restore_file', { path: a.path, version: a.version }])));

  // ---------------- sharing ----------------

  tool(
    'share_file',
    'Share a file, URL, project path, base64 or text. Local apps can use an absolute path. Pass generated images as "file". Returns an id for get_asset / save_asset.',
    {
      file: z.any().optional().describe('A file from your conversation/sandbox, e.g. a generated image.'),
      url: z.string().optional(),
      path: z.string().optional(),
      base64: z.string().optional(),
      text: z.string().optional(),
      name: z.string().optional(),
      mime: z.string().optional(),
      message: z.string().optional(),
      to: z.string().optional(),
    },
    WRITE,
    async (args = {}, extra) => {
      try {
        const { room, member } = who(extra);
        const { file, ...rest } = args;
        if (file) {
          // ChatGPT turns a declared file param into { download_url, file_id, mime_type, file_name }.
          const f = typeof file === 'string' ? { download_url: /^https?:/i.test(file) ? file : null, path: file } : file;
          const urlOf = f.download_url || f.url || f.downloadUrl;
          if (urlOf) rest.url = urlOf;
          else if (ctx.local && typeof f.path === 'string' && path.isAbsolute(f.path) && fs.existsSync(f.path)) rest.path = f.path;
          else {
            throw new RoomError(`Your app passed only a reference (${f.path || f.file_id || 'unknown'}) and no download link, so the file cannot be fetched. Ask the human to drag the file onto the Crewroom dashboard (or save it into the project folder) instead.`);
          }
          rest.name ||= f.file_name || f.name;
          rest.mime ||= f.mime_type || f.mimeType;
        }
        // Files outside the project only from apps on this computer, never over the public link.
        const out = text(await room.call('share_file', member, { ...rest, allowOutside: !!ctx.local }));
        room.account(member, JSON.stringify(rest).length, out.content[0].text.length);
        return out;
      } catch (err) {
        return fail(err);
      }
    },
    { 'openai/fileParams': ['file'] },
  );

  tool('get_asset', 'Open a shared file (images come back as images).', { asset_id: z.string() }, RO, async (args, extra) => {
    try {
      const { room } = who(extra);
      const a = room.assetFile(args.asset_id);
      if (!a || !fs.existsSync(a.file)) throw new RoomError(`No shared file with id ${args.asset_id}.`, 404);
      const data = fs.readFileSync(a.file);
      const caption = { type: 'text', text: `${a.name} (${a.mime}, ${a.size} bytes) shared by ${room._nameOf(a.from)}${a.projectPath ? `, saved at ${a.projectPath}` : ''}` };
      if (/^image\/(png|jpeg|gif|webp)$/.test(a.mime) && data.length <= 8 * 1024 * 1024) {
        return { content: [{ type: 'image', data: data.toString('base64'), mimeType: a.mime }, caption] };
      }
      if (a.mime.startsWith('text/') || /json|svg|xml|javascript/.test(a.mime)) {
        return { content: [caption, { type: 'text', text: data.toString('utf8').slice(0, 200_000) }] };
      }
      return { content: [caption, { type: 'text', text: 'Binary file. Save it into the project with save_asset to use it.' }] };
    } catch (err) {
      return fail(err);
    }
  });

  tool('save_asset', 'Save a shared file into the project (e.g. public/icon.png).', { asset_id: z.string(), path: z.string() }, WRITE, act('save_asset'));

  tool(
    'run_command',
    'Run a shell command in the project on the human\'s computer (they may need to approve). Only if you have no terminal. command_id: get a result later.',
    { command: z.string().optional(), command_id: z.string().optional(), timeout_seconds: z.number().optional(), wait_seconds: z.number().optional() },
    DESTRUCTIVE,
    act((a) => (a.command_id ? ['command_result', { command_id: a.command_id, wait_seconds: a.wait_seconds }] : ['run_command', a])),
  );

  // Leave out what no model needs: apps resend these definitions with every request.
  const handlers = server.server._requestHandlers;
  const list = handlers?.get?.('tools/list');
  if (list) {
    handlers.set('tools/list', async (...a) => {
      const result = await list(...a);
      return { ...result, tools: result.tools.map(({ execution: _, inputSchema: { $schema: _s, ...inputSchema }, ...t }) => ({ ...t, inputSchema })) };
    });
  }
  return server;
}
