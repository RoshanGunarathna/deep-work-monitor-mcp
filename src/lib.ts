/**
 * Pure helpers for the MCP server: dates, shutdown figures and stats.
 * No network or crypto here, so they are unit-tested directly (tests/mcp.test.ts).
 */

import { getDayTypeForDate } from './core/dayType';
import type { ContextualNote, DayType, Philosophy, ShutdownLog, TimeBlock, UserProfile } from './core/types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 864e5;

export function isRealDate(d: string): boolean {
  if (!DATE_RE.test(d)) return false;
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(d);
}

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Number of days from `from` to `to`, both included (0 or less when `to` is before `from`). */
export function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

/** Monday to Sunday of the week containing `date`. */
export function weekBounds(date: string): { from: string; to: string } {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const from = addDays(date, dow === 0 ? -6 : 1 - dow);
  return { from, to: addDays(from, 6) };
}

/** Today's date on this machine, like the app's getTodayDateString. */
export function localToday(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function blockMinutes(b: Pick<TimeBlock, 'startTime' | 'endTime'>): number {
  const [sh, sm] = b.startTime.split(':').map(Number);
  const [eh, em] = b.endTime.split(':').map(Number);
  return Math.max(0, eh * 60 + em - (sh * 60 + sm));
}

/** Same figures as the app's performShutdown, for one day's blocks and notes. */
export function shutdownFigures(dayBlocks: TimeBlock[], dayNotes: Pick<ContextualNote, 'id'>[]) {
  const deepMinutes = dayBlocks.filter((b) => b.category === 'deep').reduce((acc, b) => acc + blockMinutes(b), 0);
  return {
    notesCount: dayNotes.length,
    deepWorkHours: parseFloat((deepMinutes / 60).toFixed(1)),
    importantTasksCompleted: dayBlocks.filter((b) => b.isImportant && b.grade === 'success').length,
  };
}

const rate = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);

/** Scoreboard-style stats for a date range, from blocks, shutdown logs and the daily capacity. */
export function computeStats(input: {
  from: string;
  to: string;
  blocks: TimeBlock[];
  logs: ShutdownLog[];
  dailyCapacityMinutes: number;
}) {
  const { from, to, dailyCapacityMinutes } = input;
  const blocks = input.blocks.filter((b) => b.date >= from && b.date <= to);
  const logs = input.logs.filter((l) => l.date >= from && l.date <= to);
  const deep = blocks.filter((b) => b.category === 'deep');
  const morningDeep = deep.filter((b) => parseInt(b.startTime.split(':')[0], 10) < 12);
  const sum = (list: TimeBlock[]) => list.reduce((acc, b) => acc + blockMinutes(b), 0);
  const deepMinutes = sum(deep);

  const dates = [...new Set([...blocks.map((b) => b.date), ...logs.map((l) => l.date)])].sort();
  const perDay = dates.map((date) => {
    const day = blocks.filter((b) => b.date === date);
    const dayDeep = day.filter((b) => b.category === 'deep');
    const dayDeepMinutes = sum(dayDeep);
    const log = logs.find((l) => l.date === date);
    return {
      date,
      deepMinutes: dayDeepMinutes,
      shallowMinutes: sum(day.filter((b) => b.category === 'shallow')),
      downtimeMinutes: sum(day.filter((b) => b.category === 'downtime')),
      capacityUsedPercent: rate(dayDeepMinutes, dailyCapacityMinutes) ?? 0,
      overCapacity: dayDeepMinutes > dailyCapacityMinutes,
      deepSuccess: dayDeep.filter((b) => b.grade === 'success').length,
      deepFailure: dayDeep.filter((b) => b.grade === 'failure').length,
      shutdown: Boolean(log),
      ...(log ? { loggedDeepWorkHours: log.deepWorkHours } : {}),
    };
  });

  return {
    from,
    to,
    dailyCapacityMinutes,
    totals: {
      blocks: blocks.length,
      deepBlocks: deep.length,
      deepMinutes,
      deepHours: parseFloat((deepMinutes / 60).toFixed(1)),
      shallowMinutes: sum(blocks.filter((b) => b.category === 'shallow')),
      downtimeMinutes: sum(blocks.filter((b) => b.category === 'downtime')),
      deepSuccess: deep.filter((b) => b.grade === 'success').length,
      deepFailure: deep.filter((b) => b.grade === 'failure').length,
      deepUngraded: deep.filter((b) => b.grade == null).length,
      /** Deep blocks graded success / all deep blocks, as the app header's completion rate. */
      deepCompletionRate: rate(deep.filter((b) => b.grade === 'success').length, deep.length),
      morningDeepCompletionRate: rate(morningDeep.filter((b) => b.grade === 'success').length, morningDeep.length),
      averageDeepSessionMinutes: deep.length ? Math.round(deepMinutes / deep.length) : null,
      importantTotal: blocks.filter((b) => b.isImportant).length,
      importantCompleted: blocks.filter((b) => b.isImportant && b.grade === 'success').length,
      shutdowns: logs.length,
      daysOverCapacity: perDay.filter((d) => d.overCapacity).length,
    },
    perDay,
  };
}

export interface DayTypeConfig {
  philosophy: Philosophy;
  defaultDeepDays: number[];
  customDayTypes: Record<string, DayType>;
}

/**
 * Effective focus/admin type of a date, with the app's own rule (getDayTypeForDate), plus the stored
 * override. On a rhythmic account every day is a focus day, so `override` is the only way to see
 * (and verify) what set_day_type saved: it takes effect once the account is bimodal.
 */
export function dayTypeInfo(
  date: string,
  cfg: DayTypeConfig
): { date: string; dayType: DayType; source: 'rhythmic' | 'custom' | 'default'; override: DayType | null } {
  const profile = {
    philosophy: cfg.philosophy,
    bimodalConfig: { defaultDeepDays: cfg.defaultDeepDays, customDayTypes: cfg.customDayTypes },
  } as UserProfile;
  const source = cfg.philosophy !== 'bimodal' ? 'rhythmic' : cfg.customDayTypes[date] ? 'custom' : 'default';
  return { date, dayType: getDayTypeForDate(date, profile), source, override: cfg.customDayTypes[date] ?? null };
}
