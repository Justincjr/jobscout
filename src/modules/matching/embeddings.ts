import { Embedder } from '../../providers/embeddings.js';
import { State } from '../../shared/schema.js';
import { redactContacts } from '../profile/index.js';

const JOB_CHARS = 1500, FACTS_PER_JOB = 5, LOCAL_WEIGHT = 0.25, CACHE_LIMIT = 20_000;
const vectors = new Map<string, number[]>();

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Cheap relevance ordering of candidate jobs. Higher is better. Never contacts a paid provider. */
export interface Shortlist { selected: string[]; skipped: string[]; method: 'embedding' | 'keyword' }

export async function shortlistJobs(state: State, jobIds: string[], limit: number, space: string, embed: Embedder | null): Promise<Shortlist> {
  if (jobIds.length <= limit) return { selected: jobIds, skipped: [], method: 'keyword' };
  const jobs = new Map(state.jobs.map(j => [j.id, j])), snapshots = new Map(state.snapshots.map(s => [s.id, s]));
  const local = new Map(state.matches.map(m => [m.jobId, m.score === null ? 0 : m.score / 100]));
  const similarity = new Map<string, number>();
  let method: Shortlist['method'] = 'keyword';
  if (embed) {
    try {
      const queries = [...state.facts.filter(f => f.verified).map(f => redactContacts(f.value)), state.preferences.roles.value].filter(Boolean);
      const rows = jobIds.map(id => { const s = snapshots.get(jobs.get(id)!.snapshotId)!; return { id, key: `${space}:${s.hash}`, text: `${s.title}\n${s.description.slice(0, JOB_CHARS)}` }; });
      const missing = rows.filter(r => !vectors.has(r.key));
      if (missing.length) {
        if (vectors.size + missing.length > CACHE_LIMIT) vectors.clear();
        const fresh = await embed(missing.map(r => r.text));
        if (fresh.length !== missing.length) throw new Error('Embedding count mismatch.');
        missing.forEach((r, i) => vectors.set(r.key, fresh[i]));
      }
      const profile = queries.length ? await embed(queries) : [];
      if (profile.length) {
        for (const r of rows) {
          const v = vectors.get(r.key)!;
          // Mean of the best few matching facts: a posting only needs to fit part of a broad profile.
          const best = profile.map(p => cosine(v, p)).sort((a, b) => b - a).slice(0, FACTS_PER_JOB);
          similarity.set(r.id, best.reduce((a, b) => a + b, 0) / best.length);
        }
        method = 'embedding';
      }
    } catch { similarity.clear(); method = 'keyword'; }
  }
  const score = (id: string) => (similarity.get(id) ?? 0) + LOCAL_WEIGHT * (local.get(id) ?? 0);
  const ordered = [...jobIds].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
  return { selected: ordered.slice(0, limit), skipped: ordered.slice(limit), method };
}
