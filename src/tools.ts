/**
 * Deep Work Monitor MCP tools, shared by the local stdio server (mcp/server.ts) and the hosted
 * endpoint (src/app/api/mcp/route.ts). The caller supplies how to reach the API, how to get the
 * vault key and what "today" is; the tools never see tokens or passphrases.
 */

import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  ENC_PREFIX,
  decryptContextualNote,
  decryptShutdownLog,
  decryptString,
  decryptTimeBlock,
  encryptContextualNote,
  encryptShutdownLog,
  encryptString,
  encryptTimeBlock,
} from './core/vault';
import type { BlockCategory, ContextualNote, DayType, ShutdownLog, SubChunk, TimeBlock, WildlyImportantGoal } from './core/types';
import type { SharedBlock } from './core/shareBlocks';
import { addDays, computeStats, dayTypeInfo, daysInclusive, isRealDate, shutdownFigures, weekBounds } from './lib';
import type { DayTypeConfig } from './lib';

/** Calls the Deep Work Monitor API as the connected user; resolves with `data` or throws a readable error. */
export type DwmApi = <T = unknown>(method: string, pathAndQuery: string, body?: unknown) => Promise<T>;

export interface DwmToolContext {
  api: DwmApi;
  /** The vault master key, null when the account has no vault; throws when it cannot be used. */
  getVaultKey: () => Promise<CryptoKey | null>;
  /** Today's date (YYYY-MM-DD) in the user's time zone. */
  today: () => string;
}

export function createDwmServer(ctx: DwmToolContext): McpServer {
  const { api, getVaultKey } = ctx;
  const localToday = ctx.today;

  /** encryptString falls back to plaintext on error; never let plaintext reach the server. */
  function assertEncrypted(key: CryptoKey | null, values: (string | undefined)[]) {
    if (!key) return;
    for (const v of values) {
      if (v && !v.startsWith(ENC_PREFIX)) throw new Error('Encryption failed; nothing was written.');
    }
  }

  // ---------------------------------------------------------------------------
  // Blocks
  // ---------------------------------------------------------------------------

  const DateSchema = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .refine(isRealDate, 'Not a real date');
  const TimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM');
  const CategorySchema = z.enum(['deep', 'shallow', 'downtime']);
  const SubChunkInput = z.object({
    id: z.string().max(100).optional(),
    label: z.string().min(1).max(500),
    durationMinutes: z.number().int().min(1).max(720).default(30),
    completed: z.boolean().default(false),
  });

  type PublicBlock = Omit<TimeBlock, 'subChunks'> & { subChunks: SubChunk[] };

  function toPublic(b: TimeBlock): PublicBlock {
    return {
      id: b.id,
      date: b.date,
      startTime: b.startTime,
      endTime: b.endTime,
      title: b.title,
      description: b.description || '',
      category: b.category,
      isImportant: Boolean(b.isImportant),
      isFreeTime: Boolean(b.isFreeTime),
      grade: b.grade ?? null,
      subChunks: (b.subChunks || []).map((s) => ({ id: s.id, label: s.label, durationMinutes: s.durationMinutes, completed: Boolean(s.completed) })),
    };
  }

  async function loadDay(date: string, key: CryptoKey | null): Promise<PublicBlock[]> {
    const raw = await api<TimeBlock[]>('GET', `/api/blocks?date=${encodeURIComponent(date)}`);
    const decrypted = await Promise.all(raw.map((b) => decryptTimeBlock(b, key)));
    return decrypted.map(toPublic).sort((a, b) => a.startTime.localeCompare(b.startTime));
  }

  async function loadRange(from: string, to: string, key: CryptoKey | null): Promise<PublicBlock[]> {
    const raw = await api<TimeBlock[]>('GET', `/api/blocks?from=${from}&to=${to}`);
    const decrypted = await Promise.all(raw.map((b) => decryptTimeBlock(b, key)));
    return decrypted
      .map(toPublic)
      .sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
  }

  function groupByDate(blocks: PublicBlock[]): { date: string; blocks: PublicBlock[] }[] {
    const days = new Map<string, PublicBlock[]>();
    for (const b of blocks) days.set(b.date, [...(days.get(b.date) ?? []), b]);
    return [...days].map(([date, list]) => ({ date, blocks: list }));
  }

  function checkRange(from: string, to: string, maxDays?: number) {
    if (to < from) throw new Error(`"to" (${to}) must not be before "from" (${from}).`);
    if (maxDays && daysInclusive(from, to) > maxDays) throw new Error(`The range can be at most ${maxDays} days.`);
  }

  function rangeQuery(from?: string, to?: string): string {
    if (from && to) checkRange(from, to);
    const q = new URLSearchParams();
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    const qs = q.toString();
    return qs ? `?${qs}` : '';
  }

  /** decryptString returns a "[🔒 ...]" placeholder when it cannot decrypt. */
  function assertReadable(values: (string | undefined)[]) {
    for (const v of values) {
      if (v && (v.startsWith(ENC_PREFIX) || v.startsWith('[🔒'))) {
        throw new Error('Some content could not be decrypted; nothing was shared.');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Notes, shutdown logs, shares
  // ---------------------------------------------------------------------------

  function toPublicNote(n: ContextualNote) {
    return {
      id: n.id,
      date: n.date,
      timestamp: n.timestamp,
      content: n.content,
      timeBlockId: n.timeBlockId || null,
      timeBlockTitle: n.timeBlockTitle || null,
      isOpenLoop: Boolean(n.isOpenLoop),
      isResolved: Boolean(n.isResolved),
    };
  }

  async function findNote(id: string, key: CryptoKey | null): Promise<ContextualNote> {
    const [raw] = await api<ContextualNote[]>('GET', `/api/notes?id=${encodeURIComponent(id)}`);
    if (!raw) throw new Error(`No note with id "${id}". Call list_notes to see note ids.`);
    return decryptContextualNote(raw, key);
  }

  function toPublicLog(l: ShutdownLog) {
    return {
      id: l.id,
      date: l.date,
      completedAt: l.completedAt,
      notesCount: l.notesCount ?? 0,
      deepWorkHours: l.deepWorkHours ?? 0,
      importantTasksCompleted: l.importantTasksCompleted ?? 0,
      reflection: l.reflection || '',
    };
  }

  interface RawShare {
    _id: string;
    token: string;
    date: string;
    blocks: SharedBlock[];
    showContents: boolean;
    isActive?: boolean;
    createdAt?: string;
  }

  /**
   * What the agent sees of a share. The token is the public link's only secret, so it never leaves this
   * process: tools address a share by its id, and the user copies the link from the app's Share page.
   */
  function toPublicShare(s: RawShare) {
    return {
      id: String(s._id),
      date: s.date,
      showContents: Boolean(s.showContents),
      isActive: s.isActive !== false,
      createdAt: s.createdAt ?? null,
      blocks: (s.blocks || []).map((b) => ({
        id: b.id,
        startTime: b.startTime,
        endTime: b.endTime,
        ...(s.showContents ? { title: b.title, category: b.category } : {}),
      })),
    };
  }

  async function findShare(id: string): Promise<RawShare> {
    const share = (await api<RawShare[]>('GET', '/api/shares')).find((s) => String(s._id) === id);
    if (!share) throw new Error(`No share link with id "${id}". Call list_shares to see your links.`);
    return share;
  }

  /** Blocks for a share: decrypted when contents are shown, otherwise times and flags only. */
  async function blocksForShare(date: string, blockIds: string[] | undefined, showContents: boolean, key: CryptoKey | null) {
    const day = await loadDay(date, key);
    if (blockIds) {
      const missing = blockIds.filter((id) => !day.some((b) => b.id === id));
      if (missing.length) throw new Error(`No block with id ${missing.map((m) => `"${m}"`).join(', ')} on ${date}.`);
    }
    const chosen = blockIds ? day.filter((b) => blockIds.includes(b.id)) : day;
    if (chosen.length === 0) throw new Error(`No blocks to share on ${date}.`);
    if (!showContents) {
      return chosen.map((b) => ({ ...b, title: '', description: '', subChunks: [] }));
    }
    assertReadable(chosen.flatMap((b) => [b.title, b.description, ...b.subChunks.map((s) => s.label)]));
    return chosen;
  }

  function checkTimes(start: string, end: string) {
    if (end <= start) throw new Error(`End time ${end} must be after start time ${start}.`);
  }

  function overlaps(blocks: PublicBlock[], start: string, end: string, exceptId?: string): string[] {
    return blocks
      .filter((b) => b.id !== exceptId && b.startTime < end && start < b.endTime)
      .map((b) => `${b.startTime}-${b.endTime} "${b.title}"`);
  }

  function toSubChunks(items: z.infer<typeof SubChunkInput>[]): SubChunk[] {
    return items.map((s) => ({
      id: s.id || `sc-${Date.now()}-${randomUUID().slice(0, 8)}`,
      label: s.label,
      durationMinutes: s.durationMinutes,
      completed: s.completed,
    }));
  }

  // ---------------------------------------------------------------------------
  // MCP server and tools
  // ---------------------------------------------------------------------------

  type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

  async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
    try {
      const result = await fn();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
    }
  }

  const server = new McpServer(
    { name: 'deep-work-monitor', version: '0.1.0' },
    {
      instructions:
        "Deep Work Monitor time-block planner. Dates are YYYY-MM-DD and times are 24-hour HH:MM in the user's local time. " +
        'Call get_day (or get_week / get_range) before changing a day so you know existing blocks and their ids. Categories: deep (focused work), ' +
        'shallow (admin, email, meetings), downtime (breaks, rest). Notes can be open loops (unfinished items to come back to). ' +
        'A share link is public: only set showContents to true when the user asks for titles to be visible. ' +
        'Goals are the user\'s wildly important goals (WIGs). Day types (focus/admin) only change the timetable for a bimodal account. ' +
        'Ask the user before deleting blocks, notes, goals or share links, or undoing a shutdown.',
    }
  );

  server.registerTool(
    'get_day',
    {
      title: 'Get a day',
      description: "List the time blocks for one day, sorted by start time, with decrypted titles.",
      inputSchema: z.object({ date: DateSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ date }) =>
      run(async () => {
        const key = await getVaultKey();
        return { date, blocks: await loadDay(date, key) };
      })
  );

  server.registerTool(
    'create_block',
    {
      title: 'Create a time block',
      description: 'Add a time block to a day. Returns the new block. Warns (does not fail) when it overlaps existing blocks.',
      inputSchema: z.object({
        date: DateSchema,
        startTime: TimeSchema,
        endTime: TimeSchema,
        title: z.string().min(1).max(500),
        description: z.string().max(5000).optional(),
        category: CategorySchema.default('deep'),
        isImportant: z.boolean().default(false),
        isFreeTime: z.boolean().default(false),
        subChunks: z.array(SubChunkInput).max(20).optional(),
      }),
    },
    async (input) =>
      run(async () => {
        checkTimes(input.startTime, input.endTime);
        const key = await getVaultKey();
        const existing = await loadDay(input.date, key);

        const block: TimeBlock = {
          id: `tb-${Date.now()}-${randomUUID().slice(0, 8)}`,
          date: input.date,
          startTime: input.startTime,
          endTime: input.endTime,
          title: input.title,
          description: input.description ?? '',
          category: input.category as BlockCategory,
          isImportant: input.isImportant,
          isFreeTime: input.isFreeTime,
          grade: null,
          subChunks: toSubChunks(input.subChunks ?? []),
        };
        const encrypted = await encryptTimeBlock(block, key);
        assertEncrypted(key, [encrypted.title, encrypted.description, ...encrypted.subChunks.map((s) => s.label)]);
        await api('POST', '/api/blocks', encrypted);

        const clashes = overlaps(existing, block.startTime, block.endTime);
        return { ...toPublic(block), ...(clashes.length ? { warning: `Overlaps: ${clashes.join('; ')}` } : {}) };
      })
  );

  server.registerTool(
    'update_block',
    {
      title: 'Update a time block',
      description:
        'Change a block on a given day: times, title, description, category, flags or sub-chunks (sub-chunks replace the whole list). ' +
        'Moving a block to another date is not supported: create a new one and delete the old one.',
      inputSchema: z.object({
        date: DateSchema.describe('The date the block is on (used to find it).'),
        id: z.string().min(1).max(100),
        startTime: TimeSchema.optional(),
        endTime: TimeSchema.optional(),
        title: z.string().min(1).max(500).optional(),
        description: z.string().max(5000).optional(),
        category: CategorySchema.optional(),
        isImportant: z.boolean().optional(),
        isFreeTime: z.boolean().optional(),
        subChunks: z.array(SubChunkInput).max(20).optional(),
      }),
    },
    async ({ date, id, ...changes }) =>
      run(async () => {
        const key = await getVaultKey();
        const day = await loadDay(date, key);
        const current = day.find((b) => b.id === id);
        if (!current) throw new Error(`No block with id "${id}" on ${date}. Call get_day to see block ids.`);

        const next: TimeBlock = {
          ...current,
          ...Object.fromEntries(Object.entries(changes).filter(([k, v]) => v !== undefined && k !== 'subChunks')),
          subChunks: changes.subChunks ? toSubChunks(changes.subChunks) : current.subChunks,
        } as TimeBlock;
        checkTimes(next.startTime, next.endTime);

        const encrypted = await encryptTimeBlock(next, key);
        const updates: Record<string, unknown> = {
          startTime: next.startTime,
          endTime: next.endTime,
          category: next.category,
          isImportant: next.isImportant,
          isFreeTime: next.isFreeTime,
        };
        if (changes.title !== undefined) updates.title = encrypted.title;
        if (changes.description !== undefined) updates.description = encrypted.description;
        if (changes.subChunks !== undefined) updates.subChunks = encrypted.subChunks;
        assertEncrypted(key, [
          updates.title as string | undefined,
          updates.description as string | undefined,
          ...((updates.subChunks as SubChunk[] | undefined) ?? []).map((s) => s.label),
        ]);
        await api('PUT', '/api/blocks', { id, updates });

        const clashes = overlaps(day, next.startTime, next.endTime, id);
        return { ...toPublic(next), ...(clashes.length ? { warning: `Overlaps: ${clashes.join('; ')}` } : {}) };
      })
  );

  server.registerTool(
    'grade_block',
    {
      title: 'Grade a time block',
      description: 'Mark a block as success or failure, or clear the grade with null.',
      inputSchema: z.object({
        id: z.string().min(1).max(100),
        grade: z.enum(['success', 'failure']).nullable(),
      }),
    },
    async ({ id, grade }) =>
      run(async () => {
        await getVaultKey();
        await api('PUT', '/api/blocks', { id, updates: { grade } });
        return { id, grade };
      })
  );

  server.registerTool(
    'delete_block',
    {
      title: 'Delete a time block',
      description: 'Permanently delete a block by id. Confirm with the user first.',
      inputSchema: z.object({ id: z.string().min(1).max(100) }),
      annotations: { destructiveHint: true },
    },
    async ({ id }) =>
      run(async () => {
        await getVaultKey();
        await api('DELETE', `/api/blocks?id=${encodeURIComponent(id)}`);
        return { id, deleted: true };
      })
  );

  // ---------------------------------------------------------------------------
  // Ranges and sub-chunks
  // ---------------------------------------------------------------------------

  const MAX_RANGE_DAYS = 62;
  const MAX_STATS_DAYS = 92;

  server.registerTool(
    'get_range',
    {
      title: 'Get a date range',
      description: `List the time blocks from one date to another (both included, at most ${MAX_RANGE_DAYS} days), grouped by date. Days without blocks are left out.`,
      inputSchema: z.object({ from: DateSchema, to: DateSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) =>
      run(async () => {
        checkRange(from, to, MAX_RANGE_DAYS);
        const key = await getVaultKey();
        return { from, to, days: groupByDate(await loadRange(from, to, key)) };
      })
  );

  server.registerTool(
    'get_week',
    {
      title: 'Get a week',
      description: 'List the time blocks for the Monday-to-Sunday week that contains the date, grouped by date.',
      inputSchema: z.object({ date: DateSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ date }) =>
      run(async () => {
        const { from, to } = weekBounds(date);
        const key = await getVaultKey();
        return { from, to, days: groupByDate(await loadRange(from, to, key)) };
      })
  );

  server.registerTool(
    'toggle_subchunk',
    {
      title: 'Tick a sub-chunk',
      description: 'Mark one sub-chunk of a block as done or not done. Without "completed" it flips the current state. Other sub-chunks are unchanged.',
      inputSchema: z.object({
        date: DateSchema.describe('The date the block is on (used to find it).'),
        blockId: z.string().min(1).max(100),
        subChunkId: z.string().min(1).max(100),
        completed: z.boolean().optional(),
      }),
    },
    async ({ date, blockId, subChunkId, completed }) =>
      run(async () => {
        const key = await getVaultKey();
        const raw = (await api<TimeBlock[]>('GET', `/api/blocks?date=${encodeURIComponent(date)}`)).find((b) => b.id === blockId);
        if (!raw) throw new Error(`No block with id "${blockId}" on ${date}. Call get_day to see block ids.`);
        const target = (raw.subChunks || []).find((s) => s.id === subChunkId);
        if (!target) throw new Error(`Block "${blockId}" has no sub-chunk "${subChunkId}".`);
        const next = completed ?? !target.completed;
        // Labels go back exactly as stored (already ciphertext), only `completed` changes.
        const subChunks = raw.subChunks.map((s) => ({
          id: s.id,
          label: s.label,
          durationMinutes: s.durationMinutes,
          completed: s.id === subChunkId ? next : Boolean(s.completed),
        }));
        await api('PUT', '/api/blocks', { id: blockId, updates: { subChunks } });
        return toPublic(await decryptTimeBlock({ ...raw, subChunks }, key));
      })
  );

  // ---------------------------------------------------------------------------
  // Notes and open loops
  // ---------------------------------------------------------------------------

  const NoteContent = z.string().max(20000).refine((v) => v.trim().length > 0, 'Content must not be empty');

  server.registerTool(
    'list_notes',
    {
      title: 'List notes',
      description: 'List notes, newest first, optionally for a date range (both included). openLoopsOnly keeps only open loops; includeResolved false hides resolved notes.',
      inputSchema: z.object({
        from: DateSchema.optional(),
        to: DateSchema.optional(),
        openLoopsOnly: z.boolean().default(false),
        includeResolved: z.boolean().default(true),
        limit: z.number().int().min(1).max(500).default(200),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ from, to, openLoopsOnly, includeResolved, limit }) =>
      run(async () => {
        const key = await getVaultKey();
        const raw = await api<ContextualNote[]>('GET', `/api/notes${rangeQuery(from, to)}`);
        const filtered = raw.filter((n) => (!openLoopsOnly || n.isOpenLoop) && (includeResolved || !n.isResolved));
        const notes = await Promise.all(filtered.slice(0, limit).map((n) => decryptContextualNote(n, key)));
        return { count: filtered.length, truncated: filtered.length > limit, notes: notes.map(toPublicNote) };
      })
  );

  server.registerTool(
    'create_note',
    {
      title: 'Create a note',
      description: 'Add a note for a date (default: today in the user time zone), optionally linked to a block on that date and marked as an open loop.',
      inputSchema: z.object({
        content: NoteContent,
        date: DateSchema.optional(),
        blockId: z.string().min(1).max(100).optional(),
        isOpenLoop: z.boolean().default(false),
      }),
    },
    async ({ content, date, blockId, isOpenLoop }) =>
      run(async () => {
        const key = await getVaultKey();
        const day = date ?? localToday();
        let timeBlockTitle: string | undefined;
        if (blockId) {
          const block = (await loadDay(day, key)).find((b) => b.id === blockId);
          if (!block) throw new Error(`No block with id "${blockId}" on ${day}. Call get_day to see block ids.`);
          timeBlockTitle = block.title;
        }
        const note: ContextualNote = {
          id: `n-${Date.now()}-${randomUUID().slice(0, 8)}`,
          timestamp: new Date().toISOString(),
          date: day,
          timeBlockId: blockId,
          timeBlockTitle,
          content: content.trim(),
          isOpenLoop,
          isResolved: false,
        };
        const encrypted = await encryptContextualNote(note, key);
        assertEncrypted(key, [encrypted.content, encrypted.timeBlockTitle]);
        await api('POST', '/api/notes', encrypted);
        return toPublicNote(note);
      })
  );

  server.registerTool(
    'update_note',
    {
      title: 'Update a note',
      description: 'Change a note: its content, the block it is linked to (null unlinks it; the block must be on the note\'s date) or whether it is an open loop.',
      inputSchema: z.object({
        id: z.string().min(1).max(100),
        content: NoteContent.optional(),
        blockId: z.string().min(1).max(100).nullable().optional(),
        isOpenLoop: z.boolean().optional(),
      }),
    },
    async ({ id, content, blockId, isOpenLoop }) =>
      run(async () => {
        const key = await getVaultKey();
        const current = await findNote(id, key);
        const next: ContextualNote = { ...current };
        const updates: Record<string, unknown> = {};
        if (content !== undefined) {
          next.content = content.trim();
          updates.content = await encryptString(next.content, key);
        }
        if (blockId === null) {
          next.timeBlockId = undefined;
          next.timeBlockTitle = undefined;
          updates.timeBlockId = null;
          updates.timeBlockTitle = null;
        } else if (blockId !== undefined) {
          const block = (await loadDay(current.date, key)).find((b) => b.id === blockId);
          if (!block) throw new Error(`No block with id "${blockId}" on ${current.date}, the note's date.`);
          next.timeBlockId = blockId;
          next.timeBlockTitle = block.title;
          updates.timeBlockId = blockId;
          updates.timeBlockTitle = await encryptString(block.title, key);
        }
        if (isOpenLoop !== undefined) {
          next.isOpenLoop = isOpenLoop;
          updates.isOpenLoop = isOpenLoop;
        }
        if (Object.keys(updates).length === 0) throw new Error('Nothing to change: give content, blockId or isOpenLoop.');
        assertEncrypted(key, [updates.content as string | undefined, (updates.timeBlockTitle as string | null) ?? undefined]);
        await api('PUT', '/api/notes', { id, updates });
        return toPublicNote(next);
      })
  );

  server.registerTool(
    'resolve_note',
    {
      title: 'Resolve a note',
      description: 'Mark a note (usually an open loop) as resolved, or unresolved with resolved: false.',
      inputSchema: z.object({ id: z.string().min(1).max(100), resolved: z.boolean().default(true) }),
    },
    async ({ id, resolved }) =>
      run(async () => {
        await getVaultKey();
        await api('PUT', '/api/notes', { id, updates: { isResolved: resolved } });
        return { id, isResolved: resolved };
      })
  );

  server.registerTool(
    'delete_note',
    {
      title: 'Delete a note',
      description: 'Permanently delete a note by id. Confirm with the user first.',
      inputSchema: z.object({ id: z.string().min(1).max(100) }),
      annotations: { destructiveHint: true },
    },
    async ({ id }) =>
      run(async () => {
        const key = await getVaultKey();
        await findNote(id, key);
        await api('DELETE', `/api/notes?id=${encodeURIComponent(id)}`);
        return { id, deleted: true };
      })
  );

  // ---------------------------------------------------------------------------
  // Shutdown ritual
  // ---------------------------------------------------------------------------

  server.registerTool(
    'list_shutdowns',
    {
      title: 'List shutdown logs',
      description: 'List daily shutdown logs (reflection, deep-work hours, important blocks completed, notes count), newest first, optionally for a date range.',
      inputSchema: z.object({ from: DateSchema.optional(), to: DateSchema.optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) =>
      run(async () => {
        const key = await getVaultKey();
        const raw = await api<ShutdownLog[]>('GET', `/api/shutdown${rangeQuery(from, to)}`);
        const logs = await Promise.all(raw.map((l) => decryptShutdownLog(l, key)));
        return { logs: logs.map(toPublicLog) };
      })
  );

  server.registerTool(
    'save_shutdown',
    {
      title: 'Save the shutdown ritual',
      description:
        'Complete the shutdown ritual for a date (default: today in the user time zone) with a reflection. Deep-work hours, important blocks ' +
        'completed and notes count are worked out like the app does. The day must have blocks. Saving again replaces that day\'s log.',
      inputSchema: z.object({
        date: DateSchema.optional(),
        reflection: z.string().max(20000).refine((v) => v.trim().length > 0, 'Reflection must not be empty'),
      }),
    },
    async ({ date, reflection }) =>
      run(async () => {
        const key = await getVaultKey();
        const day = date ?? localToday();
        const blocks = await loadDay(day, key);
        if (blocks.length === 0) throw new Error(`No blocks on ${day}: the shutdown ritual needs a planned day.`);
        const [notes, existing] = await Promise.all([
          api<ContextualNote[]>('GET', `/api/notes?from=${day}&to=${day}`),
          api<ShutdownLog[]>('GET', `/api/shutdown?from=${day}&to=${day}`),
        ]);
        const log: ShutdownLog = {
          id: existing[0]?.id ?? `sd-${Date.now()}`,
          date: day,
          completedAt: new Date().toISOString(),
          ...shutdownFigures(blocks, notes),
          reflection: reflection.trim(),
        };
        const encrypted = await encryptShutdownLog(log, key);
        assertEncrypted(key, [encrypted.reflection]);
        await api('POST', '/api/shutdown', encrypted);
        return toPublicLog(log);
      })
  );

  // ---------------------------------------------------------------------------
  // Share links (public)
  // ---------------------------------------------------------------------------

  const ShareId = z.string().regex(/^[a-f0-9]{24}$/, 'Share ids are 24 hex characters (from list_shares)');
  const BlockIds = z.array(z.string().min(1).max(100)).min(1).max(50);

  server.registerTool(
    'list_shares',
    {
      title: 'List share links',
      description:
        'List your public share links with their id, date, whether titles are shown and whether the link is active. ' +
        'The link itself is not shown here: the user copies it from the app\'s Share page.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        await getVaultKey();
        return { shares: (await api<RawShare[]>('GET', '/api/shares')).map(toPublicShare) };
      })
  );

  server.registerTool(
    'create_share',
    {
      title: 'Create a share link',
      description:
        'Create a PUBLIC link to one day\'s blocks (all blocks, or the given blockIds). With showContents false (default) viewers see only ' +
        'busy times; with true they also see titles and descriptions, which are then stored readable on the server. ' +
        'Returns the share\'s id; the user copies the link from the app\'s Share page.',
      inputSchema: z.object({ date: DateSchema, blockIds: BlockIds.optional(), showContents: z.boolean().default(false) }),
    },
    async ({ date, blockIds, showContents }) =>
      run(async () => {
        const key = await getVaultKey();
        const blocks = await blocksForShare(date, blockIds, showContents, key);
        const share = await api<RawShare>('POST', '/api/shares', { date, blocks, showContents });
        return toPublicShare(share);
      })
  );

  server.registerTool(
    'update_share',
    {
      title: 'Update a share link',
      description:
        'Change a share link: its date, its blocks or whether titles are shown. Block contents are refreshed from the current timetable. ' +
        'Without blockIds it keeps the same blocks (or all blocks when the date changes).',
      inputSchema: z.object({ id: ShareId, date: DateSchema.optional(), blockIds: BlockIds.optional(), showContents: z.boolean().optional() }),
    },
    async ({ id, date, blockIds, showContents }) =>
      run(async () => {
        const key = await getVaultKey();
        const current = await findShare(id);
        const nextDate = date ?? current.date;
        const nextShow = showContents ?? Boolean(current.showContents);
        let ids = blockIds;
        if (!ids && nextDate === current.date) {
          const dayIds = new Set((await loadDay(nextDate, key)).map((b) => b.id));
          ids = current.blocks.map((b) => b.id).filter((id) => dayIds.has(id));
          if (ids.length === 0) throw new Error(`The shared blocks no longer exist on ${nextDate}: give blockIds.`);
        }
        const blocks = await blocksForShare(nextDate, ids, nextShow, key);
        const share = await api<RawShare>('PUT', '/api/shares', { token: current.token, date: nextDate, blocks, showContents: nextShow });
        return toPublicShare(share);
      })
  );

  server.registerTool(
    'set_share_active',
    {
      title: 'Pause or resume a share link',
      description: 'Pause (active: false) or resume (active: true) a share link. A paused link shows "not found" to viewers.',
      inputSchema: z.object({ id: ShareId, active: z.boolean() }),
    },
    async ({ id, active }) =>
      run(async () => {
        await getVaultKey();
        const { token } = await findShare(id);
        const share = await api<RawShare>('PATCH', '/api/shares', { token, isActive: active });
        return toPublicShare(share);
      })
  );

  server.registerTool(
    'delete_share',
    {
      title: 'Delete a share link',
      description: 'Permanently delete a share link. Confirm with the user first.',
      inputSchema: z.object({ id: ShareId }),
      annotations: { destructiveHint: true },
    },
    async ({ id }) =>
      run(async () => {
        await getVaultKey();
        const { token } = await findShare(id);
        await api('DELETE', `/api/shares?token=${encodeURIComponent(token)}`);
        return { id, deleted: true };
      })
  );

  // ---------------------------------------------------------------------------
  // Settings and stats
  // ---------------------------------------------------------------------------

  interface Settings {
    name: string;
    dailyCapacityMinutes: number;
    language: 'en' | 'si';
  }

  server.registerTool(
    'get_settings',
    {
      title: 'Get settings',
      description: 'Your display name, daily deep-work capacity in minutes and app language (en = English, si = Sinhala).',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        await getVaultKey();
        return api<Settings>('GET', '/api/profile/settings');
      })
  );

  server.registerTool(
    'update_settings',
    {
      title: 'Update settings',
      description: 'Change your display name, daily deep-work capacity (60-600 minutes) and/or app language (en = English, si = Sinhala).',
      inputSchema: z.object({
        name: z.string().max(100).refine((v) => v.trim().length > 0, 'Name must not be empty').optional(),
        dailyCapacityMinutes: z.number().int().min(60).max(600).optional(),
        language: z.enum(['en', 'si']).optional(),
      }),
    },
    async ({ name, dailyCapacityMinutes, language }) =>
      run(async () => {
        if (name === undefined && dailyCapacityMinutes === undefined && language === undefined) {
          throw new Error('Nothing to change: give name, dailyCapacityMinutes or language.');
        }
        await getVaultKey();
        return api<Settings>('PUT', '/api/profile/settings', { name: name?.trim(), dailyCapacityMinutes, language });
      })
  );

  server.registerTool(
    'get_stats',
    {
      title: 'Get stats',
      description:
        `Scoreboard stats for a date range (at most ${MAX_STATS_DAYS} days), worked out from blocks, shutdown logs and the daily capacity: ` +
        'minutes per category, deep completion rate (deep blocks graded success / all deep blocks), morning rate, average deep session, ' +
        'important blocks completed, shutdowns and days over capacity, plus a per-day breakdown.',
      inputSchema: z.object({ from: DateSchema, to: DateSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) =>
      run(async () => {
        checkRange(from, to, MAX_STATS_DAYS);
        const key = await getVaultKey();
        const [blocks, logs, settings] = await Promise.all([
          loadRange(from, to, key),
          api<ShutdownLog[]>('GET', `/api/shutdown?from=${from}&to=${to}`),
          api<Settings>('GET', '/api/profile/settings'),
        ]);
        return computeStats({ from, to, blocks, logs, dailyCapacityMinutes: settings.dailyCapacityMinutes });
      })
  );

  // ---------------------------------------------------------------------------
  // Undo shutdown
  // ---------------------------------------------------------------------------

  server.registerTool(
    'undo_shutdown',
    {
      title: 'Undo the shutdown ritual',
      description: 'Delete the shutdown log (and its reflection) for a date (default: today in the user time zone), reopening that day. Confirm with the user first.',
      inputSchema: z.object({ date: DateSchema.optional() }),
      annotations: { destructiveHint: true },
    },
    async ({ date }) =>
      run(async () => {
        await getVaultKey();
        const day = date ?? localToday();
        const existing = await api<ShutdownLog[]>('GET', `/api/shutdown?from=${day}&to=${day}`);
        if (existing.length === 0) throw new Error(`There is no shutdown log for ${day}.`);
        await api('DELETE', `/api/shutdown?date=${day}`);
        return { date: day, undone: true };
      })
  );

  // ---------------------------------------------------------------------------
  // Goals (WIGs)
  // ---------------------------------------------------------------------------

  const GoalId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, 'Use the goal id from list_goals');

  async function loadGoals(key: CryptoKey | null): Promise<WildlyImportantGoal[]> {
    const raw = await api<WildlyImportantGoal[]>('GET', '/api/profile/goals');
    return Promise.all(raw.map(async (g) => ({ id: g.id, title: await decryptString(g.title, key), completed: Boolean(g.completed) })));
  }

  async function findGoal(id: string, key: CryptoKey | null): Promise<WildlyImportantGoal> {
    const goal = (await loadGoals(key)).find((g) => g.id === id);
    if (!goal) throw new Error(`No goal with id "${id}". Call list_goals to see goal ids.`);
    return goal;
  }

  server.registerTool(
    'list_goals',
    {
      title: 'List goals',
      description: 'List your wildly important goals (WIGs) with their completed state.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const key = await getVaultKey();
        return { goals: await loadGoals(key) };
      })
  );

  server.registerTool(
    'add_goal',
    {
      title: 'Add a goal',
      description: 'Add a wildly important goal (at most 20).',
      inputSchema: z.object({ title: z.string().max(2000).refine((v) => v.trim().length > 0, 'Title must not be empty') }),
    },
    async ({ title }) =>
      run(async () => {
        const key = await getVaultKey();
        const goal: WildlyImportantGoal = { id: `wig-${Date.now()}-${randomUUID().slice(0, 8)}`, title: title.trim(), completed: false };
        const encryptedTitle = await encryptString(goal.title, key);
        assertEncrypted(key, [encryptedTitle]);
        await api('POST', '/api/profile/goals', { id: goal.id, title: encryptedTitle, completed: false });
        return goal;
      })
  );

  server.registerTool(
    'toggle_goal',
    {
      title: 'Complete a goal',
      description: 'Mark a goal as completed or not. Without "completed" it flips the current state.',
      inputSchema: z.object({ id: GoalId, completed: z.boolean().optional() }),
    },
    async ({ id, completed }) =>
      run(async () => {
        const key = await getVaultKey();
        const goal = await findGoal(id, key);
        const next = completed ?? !goal.completed;
        await api('PATCH', '/api/profile/goals', { id, completed: next });
        return { ...goal, completed: next };
      })
  );

  server.registerTool(
    'delete_goal',
    {
      title: 'Delete a goal',
      description: 'Permanently delete a goal. Confirm with the user first.',
      inputSchema: z.object({ id: GoalId }),
      annotations: { destructiveHint: true },
    },
    async ({ id }) =>
      run(async () => {
        const key = await getVaultKey();
        await findGoal(id, key);
        await api('DELETE', `/api/profile/goals?id=${encodeURIComponent(id)}`);
        return { id, deleted: true };
      })
  );

  // ---------------------------------------------------------------------------
  // Day types (bimodal focus/admin days)
  // ---------------------------------------------------------------------------

  const Weekday = z.number().int().min(0).max(6);

  server.registerTool(
    'get_day_types',
    {
      title: 'Get day types',
      description:
        `The focus or admin type of each date from "from" to "to" (default: this week; at most ${MAX_RANGE_DAYS} days), with the source ` +
        '(custom override, default deep days, or rhythmic: every day is a focus day) and the stored override (focus, admin or null, ' +
        'shown even on a rhythmic account), plus the philosophy and default deep days (0 = Sunday ... 6 = Saturday).',
      inputSchema: z.object({ from: DateSchema.optional(), to: DateSchema.optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) =>
      run(async () => {
        await getVaultKey();
        const week = weekBounds(localToday());
        const start = from ?? (to ? addDays(to, -6) : week.from);
        const end = to ?? (from ? addDays(from, 6) : week.to);
        checkRange(start, end, MAX_RANGE_DAYS);
        const cfg = await api<DayTypeConfig>('GET', '/api/profile/day-types');
        const days = Array.from({ length: daysInclusive(start, end) }, (_, i) => dayTypeInfo(addDays(start, i), cfg));
        return { philosophy: cfg.philosophy, defaultDeepDays: cfg.defaultDeepDays, days };
      })
  );

  server.registerTool(
    'set_day_type',
    {
      title: 'Set a day type',
      description:
        'Make a date a focus or admin day, or clear the override with null so it follows the default deep days. Returns the stored override. ' +
        'On a rhythmic account the override is saved but every day stays a focus day until the account is bimodal (changed in the app).',
      inputSchema: z.object({ date: DateSchema, dayType: z.enum(['focus', 'admin']).nullable() }),
    },
    async ({ date, dayType }) =>
      run(async () => {
        await getVaultKey();
        const cfg = await api<DayTypeConfig>('PATCH', '/api/profile/day-types', { date, dayType: dayType as DayType | null });
        const info = dayTypeInfo(date, cfg);
        if (cfg.philosophy === 'bimodal') return info;
        return {
          ...info,
          note: 'Saved. This account is rhythmic, so every day is a focus day; the override applies once the account is bimodal.',
        };
      })
  );

  server.registerTool(
    'set_default_deep_days',
    {
      title: 'Set the default deep days',
      description: 'Set which weekdays are focus days by default (0 = Sunday, 1 = Monday ... 6 = Saturday); other days are admin days. Only affects a bimodal account.',
      inputSchema: z.object({ days: z.array(Weekday).min(1).max(7) }),
    },
    async ({ days }) =>
      run(async () => {
        await getVaultKey();
        const cfg = await api<DayTypeConfig>('PUT', '/api/profile/day-types', { defaultDeepDays: days });
        return { philosophy: cfg.philosophy, defaultDeepDays: cfg.defaultDeepDays };
      })
  );


  return server;
}
