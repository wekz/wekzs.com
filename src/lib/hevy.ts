// Build-time data layer for the Hevy workout API.
// Runs only during `astro build` (Node.js environment) — never in the browser.
// Cache strategy: disk file (.hevy-cache.json) keyed by day+version, so the
// API is called at most once per day. Each deploy on Vercel refetches.
import fs from 'node:fs';
import path from 'node:path';

export type Bucket   = { start: string; volume: number; count: number };
export type HevyData = { weekly: Bucket[] };

const CACHE_VERSION = 4;
const CACHE_FILE    = path.resolve('.hevy-cache.json');
const MAX_PAGES     = 40;

const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Monday that starts the week containing `d`, at local midnight.
function mondayOf(d: Date): Date {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
  return m;
}

function emptyBuckets(weeks: number): Bucket[] {
  const thisMonday = mondayOf(new Date());
  return Array.from({ length: weeks }, (_, i) => {
    const d = new Date(thisMonday);
    d.setDate(d.getDate() - (weeks - 1 - i) * 7);
    return { start: iso(d), volume: 0, count: 0 };
  });
}

function processWorkouts(workouts: any[], buckets: Bucket[]) {
  const byStart = new Map(buckets.map(b => [b.start, b]));
  for (const w of workouts) {
    const b = byStart.get(iso(mondayOf(new Date(w.start_time))));
    if (!b) continue;
    b.count++;
    let vol = 0;
    for (const ex of w.exercises ?? [])
      for (const s of ex.sets ?? []) vol += (s.weight_kg ?? 0) * (s.reps ?? 0);
    b.volume += vol;
  }
}

async function fetchPage(key: string, page: number) {
  const res = await fetch(`https://api.hevyapp.com/v1/workouts?page=${page}&pageSize=10`, {
    headers: { 'api-key': key, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Hevy page ${page}: ${res.status}`);
  return res.json();
}

// In-memory singleton — one fetch per build regardless of how many components call this
let buildPromise: Promise<HevyData> | null = null;

export function getHevyData(weeks: number): Promise<HevyData> {
  if (buildPromise) return buildPromise;
  buildPromise = _fetch(weeks);
  return buildPromise;
}

async function _fetch(weeks: number): Promise<HevyData> {
  const today = iso(new Date());
  try {
    const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    if (cached.v === CACHE_VERSION && cached.weeks === weeks && cached.day === today) {
      return { weekly: cached.buckets };
    }
  } catch { /* cache miss */ }

  const buckets = emptyBuckets(weeks);
  const key     = import.meta.env.HEVY_API_KEY;
  let haveReal  = false;

  if (key) {
    try {
      const first = await fetchPage(key, 1);
      processWorkouts(first.workouts ?? [], buckets);
      const pageCount = Math.min(first.page_count ?? 1, MAX_PAGES);
      const rest = await Promise.all(
        Array.from({ length: Math.max(0, pageCount - 1) }, (_, i) => fetchPage(key, i + 2))
      );
      for (const p of rest) processWorkouts(p.workouts ?? [], buckets);
      haveReal = buckets.some(b => b.volume > 0);
    } catch (e) {
      console.warn('[hevy] fetch failed, using mock data:', e);
    }
  }

  if (!haveReal) {
    buckets.forEach((b, i) => {
      b.count  = Math.round(2 + Math.random() * 3);
      b.volume = Math.round((8000 + i * 220 + Math.random() * 6000) * (b.count / 4));
    });
  }

  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ v: CACHE_VERSION, day: today, weeks, buckets }));
  } catch { /* best-effort */ }

  return { weekly: buckets };
}
