const TOKEN = process.env.GH_PAT || process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const STREAMER = 'a28c1be1-bb11-43fc-935a-c6c85bbb40e7';
const API = `https://otobanana.com/api/livestreams?streamerId=${STREAMER}`;
const SLEEP = 25000;
const MAX_RUN_MS = 5.6 * 3600 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getLive() {
  try {
    const r = await fetch(API, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!r.ok) {
      console.log('api status', r.status);
      return null;
    }
    const j = await r.json();
    const items = j.items || [];
    const live = items.find((x) => x.status === 'live');
    return live || null;
  } catch (e) {
    console.log('api err', e.message);
    return null;
  }
}

async function dispatch(workflow, inputs) {
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main', inputs: inputs || {} }),
  });
  console.log('dispatch', workflow, r.status, JSON.stringify(inputs || {}));
  return r.ok;
}

(async () => {
  const start = Date.now();
  const seen = new Set();
  let failStreak = 0;
  console.log('watchdog start', new Date().toISOString());
  while (Date.now() - start < MAX_RUN_MS) {
    const live = await getLive();
    if (live) {
      failStreak = 0;
      const id = live.id;
      const title = live.title || '';
      console.log('LIVE', id, title);
      if (!seen.has(id)) {
        seen.add(id);
        await dispatch('record.yml', { live_id: id });
      }
    } else {
      failStreak++;
      if (failStreak % 40 === 0) {
        console.log('still waiting, checks:', failStreak, 'at', new Date().toISOString());
      }
    }
    await sleep(SLEEP);
  }
  console.log('watchdog timeout, chaining next');
  await dispatch('watchdog.yml', {});
})();
