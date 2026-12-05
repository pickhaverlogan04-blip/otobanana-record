const TOKEN = process.env.GH_PAT || process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const SLEEP = 25000;
const MAX_RUN_MS = 5.6 * 3600 * 1000;

// 监控中的主播
const STREAMERS = [
  { uid: 'a28c1be1-bb11-43fc-935a-c6c85bbb40e7', name: 'のん' },
  { uid: '8a1bb465-3212-4041-b051-47df7b553a8f', name: 'かも' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getLive(uid) {
  try {
    const r = await fetch(`https://otobanana.com/api/livestreams?streamerId=${uid}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!r.ok) {
      console.log('api status', uid, r.status);
      return null;
    }
    const j = await r.json();
    return (j.items || []).find((x) => x.status === 'live') || null;
  } catch (e) {
    console.log('api err', uid, e.message);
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
  let rounds = 0;
  console.log('watchdog start', new Date().toISOString(), 'monitoring', STREAMERS.length);

  while (Date.now() - start < MAX_RUN_MS) {
    rounds++;
    for (const s of STREAMERS) {
      const live = await getLive(s.uid);
      if (!live) continue;
      const key = s.uid + '|' + live.id;
      console.log('LIVE', s.name, live.id, live.title || '');
      if (!seen.has(key)) {
        seen.add(key);
        await dispatch('record.yml', { live_id: live.id, streamer_uid: s.uid });
      }
    }
    if (rounds % 40 === 0) {
      console.log('round', rounds, 'at', new Date().toISOString());
    }
    await sleep(SLEEP);
  }
  console.log('watchdog timeout, chaining next');
  await dispatch('watchdog.yml', {});
})();
