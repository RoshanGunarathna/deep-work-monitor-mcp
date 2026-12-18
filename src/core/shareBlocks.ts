import type { BlockCategory, SubChunk } from './types';

/** A block as stored in a public share link. */
export interface SharedBlock {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  title: string;
  description: string;
  category: BlockCategory;
  isImportant: boolean;
  isFreeTime: boolean;
  grade: 'success' | 'failure' | null;
  subChunks: SubChunk[];
}
