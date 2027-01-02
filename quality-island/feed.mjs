import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { combineAccounts, readQuality } from './accounts.mjs';

const configFile = new URL('./accounts.json', import.meta.url);
const channel = createConnection(String.raw`\\.\pipe\quality-island-${globalThis.islandOwner}`);
const closed = new Promise(resolve => channel.once('close', resolve));
channel.on('error', () => channel.destroy());
let task, timer, source, pageUrl, tiers, navigate = true;
let stepMs = 0, lastStart = 0, next = 0, slots = [];

function publish(data) {
  if (!channel.destroyed) channel.write(JSON.stringify(data) + '\n');
}

// The original single-account setup uses the summary the signed-in page loads.
async function watchSummary(page) {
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
}

async function fromPage(page) {
  if (navigate) await page.goto(pageUrl);
  else await page.reload();
  await page.waitForFunction(() => window.__qualityIslandSummary != null, undefined, { timeout: 4500 });
  const summary = await page.evaluate(() => window.__qualityIslandSummary);
  navigate = false;
  return { summary };
}

async function sampleQuality(page, slot, refreshTiers) {
  if (slot.reading) return;
  slot.reading = true;
  try {
    const result = source
      ? await readQuality(page, source, slot.account, refreshTiers, new URL(pageUrl).origin)
      : await fromPage(page);
    slot.summary = result.summary;
    if (refreshTiers) tiers = result.tiers;
    if (slots.every(s => s.summary)) publish(combineAccounts(slots.map(s => s.summary), tiers));
  } catch {
    navigate = true;
    slot.summary = null;
    publish({ error: 'summary unavailable' });
  } finally {
    slot.reading = false;
  }
}

try {
  await once(channel, 'connect');
  try {
    source = JSON.parse((await readFile(configFile, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  slots = (source?.accounts ?? [null]).map((account, index) => ({ account, index, summary: null, reading: false }));
  task = await createTaskSpace(`quality-island-feed-${globalThis.islandOwner}`);
  const page = task.page('p1');
  if (!source) await watchSummary(page);
  let opening = false;
  async function tick() {
    if (!stepMs || opening || channel.destroyed) return;
    if (source && navigate) {
      opening = true;
      try {
        await page.goto(new URL('/', pageUrl).href);
        navigate = false;
      } catch {
        lastStart = Date.now();
        publish({ error: 'page unavailable' });
        schedule();
        return;
      } finally { opening = false; }
      if (!stepMs || channel.destroyed) return;
    }
    const slot = slots[next];
    next = (next + 1) % slots.length;
    lastStart = Date.now();
    schedule();
    if (source?.usageUrl) publish({ kind: 'usage', accountIndex: slot.index });
    void sampleQuality(page, slot, next === 0);
  }
  function schedule() {
    clearTimeout(timer);
    if (stepMs && !channel.destroyed) timer = setTimeout(tick, Math.max(0, lastStart + stepMs - Date.now()));
  }
  const controls = createInterface({ input: channel, crlfDelay: Infinity });
  controls.on('line', line => {
    const message = JSON.parse(line);
    pageUrl = message.pageUrl;
    stepMs = message.seconds * 1000 / slots.length;
    schedule();
  });
  await closed;
  controls.close();
} finally {
  clearTimeout(timer);
  channel.destroy();
  await task?.finish({ keep: [] });
}
