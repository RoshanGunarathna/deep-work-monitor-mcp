export type Philosophy = 'rhythmic' | 'bimodal';

export type DayType = 'focus' | 'admin';

export interface BimodalConfig {
  defaultDeepDays: number[]; // 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat (default: [1, 3, 5])
  customDayTypes?: Record<string, DayType>; // YYYY-MM-DD -> 'focus' | 'admin'
}

export interface WildlyImportantGoal {
  id: string;
  title: string;
  completed: boolean;
}

export interface UserProfile {
  name: string;
  email: string;
  avatarUrl: string;
  philosophy: Philosophy;
  bimodalConfig?: BimodalConfig;
  wigs: WildlyImportantGoal[];
  isPro: boolean;
  dailyCapacityMinutes?: number;
  vaultSalt?: string;
  vaultVerifier?: string;
  vaultRecoverySalt?: string;
  vaultMasterKeyEncryptedByPassphrase?: string;
  vaultMasterKeyEncryptedByRecovery?: string;
  isVaultConfigured?: boolean;
}

export type BlockCategory = 'deep' | 'shallow' | 'downtime';

export interface SubChunk {
  id: string;
  label: string;
  durationMinutes: number;
  completed: boolean;
}

export interface TimeBlock {
  id: string;
  date: string; // YYYY-MM-DD
  startTime: string; // "03:30", "06:00", "08:00"
  endTime: string;
  title: string;
  description: string;
  category: BlockCategory;
  isImportant: boolean;
  isFreeTime?: boolean;
  grade: 'success' | 'failure' | null;
  subChunks: SubChunk[];
}

export interface ContextualNote {
  id: string;
  timestamp: string; // ISO string
  date: string; // YYYY-MM-DD
  timeBlockId?: string;
  timeBlockTitle?: string;
  content: string;
  isOpenLoop: boolean;
  isResolved: boolean;
}

export interface ShutdownLog {
  id: string;
  date: string; // YYYY-MM-DD
  completedAt: string; // ISO string
  notesCount: number;
  deepWorkHours: number;
  importantTasksCompleted: number;
  reflection?: string;
}
