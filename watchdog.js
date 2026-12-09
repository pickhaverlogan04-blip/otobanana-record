const TOKEN = process.env.GH_PAT || process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const SLEEP = 25000;
const MAX_RUN_MS = 5.6 * 3600 * 1000;
const FETCH_TIMEOUT = 15000;
const MAX_CONSECUTIVE_FAIL = 12; // 连续失败 12 次（约 5 分钟）就退出，交给 cron 兜底重启

// 长期监控的主播（用户明确：长期只有这两个，每场都录）
const STREAMERS = [
  { uid: 'a28c1be1-bb11-43fc-935a-c6c85bbb40e7', name: 'のん', useAlt: '0' },
  { uid: '8a1bb465-3212-4041-b051-47df7b553a8f', name: 'かも', useAlt: '1' },
  // しゅの：长期录制（用户 2026-12-09 指定）。没有专属账号，用灵活分配
  { uid: 'a03b9c27-e2a5-4032-a0ae-5f4eb82d6959', name: 'しゅの', useAlt: '1', flexible: true },
];

// 临时录制的主播：录满 remainStreams 场就自动从列表移除（用户说录几场就录几场）
let TEMP_STREAMERS = [
  // 雨宮夕陽：录 2 场。第一场已在手动录制中（2cc5238c），所以这里还剩 1 场
  { uid: 'fe321ca2-8558-4b03-8424-7e01d279e2f3', name: '雨宮夕陽', useAlt: '0', flexible: true, remainStreams: 1 },
  // 以下为此前用户点名要录、但还没录成功的，各录 1 场
  { uid: '53928009-faca-498b-8539-fa2ba6da75b9', name: 'ろーたーちゃん', useAlt: '0', flexible: true, remainStreams: 1 },
  { uid: '7b3efd4b-7a7f-4b7f-9eb6-d95bdaf55c77', name: '小奈', useAlt: '1', flexible: true, remainStreams: 1 },
  { uid: '9ac58961-f225-4ca8-99e2-96149663f0de', name: 'まお', useAlt: '0', flexible: true, remainStreams: 1 },
  { uid: 'a19005bb-918d-4d65-a0ad-efa3da0cfc44', name: 'xxx', useAlt: '1', flexible: true, remainStreams: 1 },
  { uid: '8c781e2f-65f6-4756-a5dc-c5f1d35f8c29', name: 'みりゅぅ', useAlt: '0', flexible: true, remainStreams: 1 },
  { uid: 'dbe9d5aa-54b5-42b5-9cec-aa52220c9db4', name: '🐈‍⬛', useAlt: '1', flexible: true, remainStreams: 1, ignoreIds: ['607d419e-2454-4828-9f33-7a762aa8a0da'] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 自检：主循环超过 3 分钟没心跳就自杀，让 self-dispatch / cron 重新拉起
let lastBeat = Date.now();
const STALL_MS = 180000;
setInterval(() => {
  const idle = Date.now() - lastBeat;
  if (idle > STALL_MS) {
    console.error('WATCHDOG STALLED for ' + Math.round(idle / 1000) + 's, exiting so it can restart');
    process.exit(1);
  }
}, 30000);

// 带超时的 fetch：避免网络抖动把整个轮询循环卡死
async function fetchT(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
  try {
    return await fetch(url, Object.assign({}, opts || {}, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function getLive(uid) {
  try {
    const r = await fetchT(`https://otobanana.com/api/livestreams?streamerId=${uid}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!r.ok) {
      console.log('api status', uid, r.status);
      return { err: 'status ' + r.status };
    }
    const j = await r.json();
    const live = (j.items || []).find((x) => x.status === 'live');
    return { live: live || null };
  } catch (e) {
    console.log('api err', uid, e.message);
    return { err: e.message };
  }
}

async function dispatch(workflow, inputs) {
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`;
  try {
    const r = await fetchT(url, {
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
  } catch (e) {
    console.log('dispatch err', workflow, e.message);
    return false;
  }
}

(async () => {
  const start = Date.now();
  const seen = new Set();
  let rounds = 0;
  let consecutiveFail = 0;
  console.log('watchdog start', new Date().toISOString(), 'monitoring', STREAMERS.length);

  while (Date.now() - start < MAX_RUN_MS) {
    rounds++;
    let roundOk = false;

    // 先查一遍所有主播的当前状态，用于"看情况分配账号"
    const liveMap = {};
    for (const s of [...STREAMERS, ...TEMP_STREAMERS]) {
      const res = await getLive(s.uid);
      if (res.err) continue;
      roundOk = true;
      liveMap[s.uid] = res.live || null;
    }

    // 统计"账号当前被谁占用"：长期主播在播算占用，临时主播已派发的任务也算占用
    // 目标是任一时刻同一个账号只服务一个直播间，避免互踢
    const accountOwner = { '0': null, '1': null, '2': null };// three accounts
    for (const s of [...STREAMERS, ...TEMP_STREAMERS]) {
      const live = liveMap[s.uid];
      if (!live) continue;
      const key = s.uid + '|' + live.id;
      const assigned = s.assignedAlt !== undefined ? String(s.assignedAlt) : null;
      // 长期主播固定占号；临时主播只有在已派发（seen 命中）时才算占用
      if (!s.flexible) {
        const fixed = String(s.useAlt);
        if (!accountOwner[fixed]) accountOwner[fixed] = s.name;
      } else if (assigned !== null && seen.has(key)) {
        if (!accountOwner[assigned]) accountOwner[assigned] = s.name;
      }
    }
    console.log('account owners now: MAIN=' + (accountOwner['0'] || '-') + ' ALT=' + (accountOwner['1'] || '-'));

    for (const s of [...STREAMERS, ...TEMP_STREAMERS]) {
      const live = liveMap[s.uid];
      if (!live) continue;
      if (s.ignoreIds && s.ignoreIds.includes(live.id)) {
        console.log('skip ignored stream', s.name, live.id);
        continue;
      }
      const key = s.uid + '|' + live.id;
      console.log('LIVE', s.name, live.id, live.title || '');
      if (seen.has(key)) continue;

      // 灵活分配：挑一个当前没被占用的账号（三个号），都忙就等
      let useAlt = String(s.useAlt || '0');
      if (s.flexible) {
        // 优先用 ALT / ALT2（主号留给 のん），再落到主号
        const order = ['2', '1', '0'];
        const picked = order.find((k) => !accountOwner[k]);
        if (!picked) {
          console.log('ALL accounts busy, defer', s.name, 'to next round');
          continue;
        }
        useAlt = picked;
        console.log('assign account for', s.name, '->', picked === '0' ? 'MAIN' : picked === '1' ? 'ALT' : 'ALT2', '(busy: MAIN=' + (accountOwner['0'] || '-') + ' ALT=' + (accountOwner['1'] || '-') + ' ALT2=' + (accountOwner['2'] || '-') + ')');
      }

      seen.add(key);
      s.assignedAlt = useAlt;
      accountOwner[useAlt] = s.name;
      const ok = await dispatch('record.yml', { live_id: live.id, streamer_uid: s.uid, use_alt: useAlt });
      if (!ok) {
        seen.delete(key);
        s.assignedAlt = undefined;
        console.log('dispatch failed, will retry next round');
      } else if (typeof s.remainStreams === 'number') {
        // 临时主播：成功录一场就减 1，减到 0 从监控里移除
        s.remainStreams--;
        console.log('temp streamer', s.name, 'remaining streams:', s.remainStreams);
        if (s.remainStreams <= 0) {
          TEMP_STREAMERS = TEMP_STREAMERS.filter((x) => x.uid !== s.uid);
          console.log('temp streamer removed from watch list:', s.name);
        }
      }
    }

    if (roundOk) {
      consecutiveFail = 0;
    } else {
      consecutiveFail++;
      console.log('round failed, consecutive =', consecutiveFail);
      if (consecutiveFail >= MAX_CONSECUTIVE_FAIL) {
        console.log('too many consecutive failures, exit to let cron restart');
        break;
      }
    }

    // 每轮都打心跳（便于排查"是不是卡住了"）
    lastBeat = Date.now();
    console.log('round', rounds, 'ok=' + roundOk, 'at', new Date().toISOString());
    await sleep(SLEEP);
  }

  if (Date.now() - start >= MAX_RUN_MS) {
    console.log('watchdog timeout, chaining next');
    await dispatch('watchdog.yml', {});
  }
})();
