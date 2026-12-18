import type { DayType, UserProfile } from './types';

/** Copied from the Deep Work Monitor app (src/lib/initialData.ts): the focus/admin type of a date. */
export const getDayTypeForDate = (dateStr: string, profile?: UserProfile): DayType => {
  if (!profile || profile.philosophy !== 'bimodal') return 'focus';

  // 1. Check custom override for this specific date
  if (profile.bimodalConfig?.customDayTypes?.[dateStr]) {
    return profile.bimodalConfig.customDayTypes[dateStr];
  }

  // 2. Default to configured deep days (default: [1, 3, 5] = Mon, Wed, Fri)
  const defaultDeepDays = profile.bimodalConfig?.defaultDeepDays || [1, 3, 5];
  const [y, m, d] = dateStr.split('-').map(Number);
  const dateObj = new Date(y, (m || 1) - 1, d || 1);
  const dayOfWeek = dateObj.getDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  return defaultDeepDays.includes(dayOfWeek) ? 'focus' : 'admin';
};
