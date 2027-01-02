import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

let qualityURL;
// ego-browser can buffer stdout until the module exits. The pipe streams every
// sample immediately and its closure also tells the worker when to finish.
const channel = createConnection(String.raw`\\.\pipe\quality-island-${globalThis.islandOwner}`);
const closed = new Promise(resolve => channel.once('close', resolve));
channel.on('error', () => channel.destroy());
let task, timer, busy = false;

try {
  await once(channel, 'connect');
  task = await createTaskSpace(`quality-island-feed-${globalThis.islandOwner}`);
  const page = task.page('p1');
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__qualityIslandSummary = null;
      const originalFetch = window.fetch;
      window.fetch = async (input, init) => {
        const response = await originalFetch(input, init);
        if (response.ok && response.headers.get('content-type')?.includes('json') &&
            (init?.method ?? input?.method ?? 'GET').toUpperCase() === 'GET') {
          response.clone().json().then(data => {
            const s = data?.summary;
            if (s?.judged != null && s.passed != null && 'pass_rate_pct' in s) {
              window.__qualityIslandSummary = s;
            }
          }).catch(() => {});
        }
        return response;
      };
    `,
  });

  let navigate = true;
  async function sample() {
    if (busy || channel.destroyed) return;
    busy = true;
    lastStart = Date.now();
    try {
      if (navigate) await page.goto(qualityURL);
      else await page.reload();
      await page.waitForFunction(() => window.__qualityIslandSummary != null, undefined, { timeout: 4500 });
      const s = await page.evaluate(() => window.__qualityIslandSummary);
      const tier = s.quality_tier;
      navigate = false;
      channel.write(JSON.stringify({
        synced_at: new Date().toISOString(),
        passed: s.passed, judged: s.judged, failed: s.failed,
        in_progress: s.in_progress, concurrency_max: s.concurrency_max ?? tier?.concurrency ?? null,
        pass_rate_pct: s.pass_rate_pct,
        quality_tier: tier ? {
          tier: tier.tier ?? null,
          spent_in_window: tier.spent_in_window ?? null,
          step_usd: tier.step_usd ?? null,
        } : null,
      }) + '\n');
    } catch {
      navigate = true;
      if (!channel.destroyed) channel.write('{"error":"summary unavailable"}\n');
    } finally {
      busy = false;
      schedule();
    }
  }

  let intervalMs = 0, lastStart = 0;
  function schedule() {
    clearTimeout(timer);
    if (!busy && intervalMs && !channel.destroyed) {
      timer = setTimeout(sample, Math.max(0, lastStart + intervalMs - Date.now()));
    }
  }
  // A zero interval pauses sampling while the panel is folded.
  const controls = createInterface({ input: channel, crlfDelay: Infinity });
  controls.on('line', line => {
    const { pageUrl, seconds } = JSON.parse(line);
    qualityURL = pageUrl;
    intervalMs = seconds * 1000;
    schedule();
  });
  await closed;
  controls.close();
} finally {
  clearTimeout(timer);
  channel.destroy();
  await task?.finish({ keep: [] });
}
