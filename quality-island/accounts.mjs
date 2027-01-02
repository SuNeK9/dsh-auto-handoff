import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = dirname(fileURLToPath(import.meta.url));
const priority = ['S', 'A', 'B', 'C', 'D', 'NEW'];

// Preserve the configured account order; use the best tier for effects and status.
export function combineAccounts(summaries, tiers) {
  const sum = select => {
    const values = summaries.map(select);
    return values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null;
  };
  const passed = sum(s => s.passed);
  const judged = sum(s => s.judged);
  if (!summaries.length || passed === null || judged === null) throw new Error('Incomplete quality data');
  const single = summaries.length === 1 ? summaries[0] : null;
  const ranks = summaries.map(s => s.quality_tier?.tier?.trim().toUpperCase() || null);
  const highest = priority.find(rank => ranks.includes(rank)) ?? ranks.find(Boolean);
  const degraded = Object.entries(tiers ?? {}).find(([key]) => key.toUpperCase() === highest)?.[1]?.degraded_1h;
  return {
    synced_at: new Date().toISOString(),
    passed, judged, failed: sum(s => s.failed), in_progress: sum(s => s.in_progress),
    concurrency_max: sum(s => s.concurrency_max ?? s.quality_tier?.concurrency),
    pass_rate_pct: single?.pass_rate_pct ?? (judged ? Math.round(passed * 1000 / judged) / 10 : null),
    quality_tier: highest ? {
      tier: highest,
      label: ranks.map(rank => rank ?? '—').join('+'),
      degraded_1h_pct: Number.isFinite(degraded) ? Math.round(degraded * 1000) / 10 : single?.quality_tier?.degraded_1h_pct ?? null,
      spent_in_window: sum(s => s.quality_tier?.spent_in_window),
      step_usd: sum(s => s.quality_tier?.step_usd),
    } : null,
  };
}

// Only reparse the configured account file after it changes.
const tokens = new Map();
async function accountToken(file) {
  const { mtimeMs, size } = await stat(file);
  const saved = tokens.get(file);
  if (saved?.mtimeMs === mtimeMs && saved.size === size) return saved.token;
  const { ls } = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!ls?.auth_token) throw new Error('Account data unavailable');
  tokens.set(file, { mtimeMs, size, token: ls.auth_token });
  return ls.auth_token;
}

export async function readQuality(page, source, account, refreshTiers, origin) {
  const file = resolve(folder, account.authFile);
  const token = await accountToken(file);
  return page.evaluate(async ({ token, qualityPath, statusPath, model, origin }) => {
    async function quality(t) {
      const url = new URL(qualityPath, origin);
      if (location.origin !== origin || url.origin !== origin) throw new Error('Quality origin mismatch');
      const response = await fetch(url.href, {
        headers: { Authorization: 'Bearer ' + t  },
        cache: 'no-store', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Quality HTTP ${response.status}`);
      const { summary } = await response.json();
      const { passed, judged, failed, in_progress, concurrency_max, quality_tier, pass_rate_pct } = summary;
      return { passed, judged, failed, in_progress, concurrency_max, quality_tier, pass_rate_pct };
    }
    async function readTiers() {
      const response = await fetch(new URL(statusPath, origin).href, {
        cache: 'no-store', signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) return null;
      const { models } = await response.json();
      return models?.find(item => item.name === model)?.tiers ?? null;
    }
    const [summary, tiers] = await Promise.all([
      quality(token), statusPath ? readTiers().catch(() => null) : null,
    ]);
    return { summary, tiers };
  }, { token, origin, qualityPath: source.qualityPath,
    statusPath: refreshTiers ? source.statusPath : null, model: source.model });
}
