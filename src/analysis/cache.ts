import type { WorkspaceAnalysis } from "./types.js";

const MAX_CACHE_ENTRIES = 8;
const MAX_CACHED_RECORDS = 400_000;
const MAX_TEXT_ELIGIBILITY_ENTRIES = 50_000;
const MAX_FILE_EXTRACTION_ENTRIES = 20_000;
const MAX_FILE_EXTRACTION_RECORDS = 500_000;
const MAX_SINGLE_FILE_EXTRACTION_RECORDS = 50_000;

interface CachedAnalysisEntry {
  value: WorkspaceAnalysis;
  weight: number;
}

export interface TextEligibilityEntry {
  bytes: number;
  modifiedMs: number;
  changedMs: number;
  identity: string;
  policyKey: string;
  isText: boolean;
}

export interface FileExtractionCacheEntry<T> {
  bytes: number;
  modifiedMs: number;
  changedMs: number;
  identity: string;
  parserVersion: number;
  weight?: number;
  data: T;
}

const cache = new Map<string, CachedAnalysisEntry>();
let totalCachedRecords = 0;

const textEligibilityCache = new Map<string, TextEligibilityEntry>();
const fileExtractionCache = new Map<string, FileExtractionCacheEntry<unknown>>();
let totalExtractionRecords = 0;

function analysisWeight(value: WorkspaceAnalysis): number {
  return value.files.length + value.symbols.length + value.relationships.length + 1;
}

export function getCachedWorkspaceAnalysis(key: string): WorkspaceAnalysis | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

export function setCachedWorkspaceAnalysis(key: string, value: WorkspaceAnalysis): void {
  const existing = cache.get(key);
  if (existing) {
    totalCachedRecords -= existing.weight;
    cache.delete(key);
  }
  const weight = analysisWeight(value);
  cache.set(key, { value, weight });
  totalCachedRecords += weight;
  while (cache.size > MAX_CACHE_ENTRIES || (cache.size > 1 && totalCachedRecords > MAX_CACHED_RECORDS)) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) totalCachedRecords -= oldest.weight;
  }
}

export function invalidateWorkspaceAnalysis(workspaceId: string): void {
  for (const [key, entry] of cache.entries()) {
    if (key.startsWith(`${workspaceId}:`)) {
      totalCachedRecords -= entry.weight;
      cache.delete(key);
    }
  }
}

export function getCachedTextEligibility(key: string): TextEligibilityEntry | undefined {
  const entry = textEligibilityCache.get(key);
  if (!entry) return undefined;
  textEligibilityCache.delete(key);
  textEligibilityCache.set(key, entry);
  return entry;
}

export function setCachedTextEligibility(key: string, entry: TextEligibilityEntry): void {
  textEligibilityCache.delete(key);
  textEligibilityCache.set(key, entry);
  while (textEligibilityCache.size > MAX_TEXT_ELIGIBILITY_ENTRIES) {
    const oldest = textEligibilityCache.keys().next().value as string | undefined;
    if (!oldest) break;
    textEligibilityCache.delete(oldest);
  }
}

export function getCachedFileExtraction<T>(key: string): FileExtractionCacheEntry<T> | undefined {
  const entry = fileExtractionCache.get(key) as FileExtractionCacheEntry<T> | undefined;
  if (!entry) return undefined;
  fileExtractionCache.delete(key);
  fileExtractionCache.set(key, entry);
  return entry;
}

export function setCachedFileExtraction<T>(key: string, entry: FileExtractionCacheEntry<T>): void {
  const weight = Math.max(1, entry.weight ?? 1);
  if (weight > MAX_SINGLE_FILE_EXTRACTION_RECORDS) return;
  const existing = fileExtractionCache.get(key);
  if (existing) {
    totalExtractionRecords -= Math.max(1, existing.weight ?? 1);
    fileExtractionCache.delete(key);
  }
  const stored: FileExtractionCacheEntry<T> = { ...entry, weight };
  fileExtractionCache.set(key, stored);
  totalExtractionRecords += weight;
  while (
    fileExtractionCache.size > MAX_FILE_EXTRACTION_ENTRIES ||
    (fileExtractionCache.size > 1 && totalExtractionRecords > MAX_FILE_EXTRACTION_RECORDS)
  ) {
    const oldestKey = fileExtractionCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = fileExtractionCache.get(oldestKey);
    fileExtractionCache.delete(oldestKey);
    if (oldest) totalExtractionRecords -= Math.max(1, oldest.weight ?? 1);
  }
}
