const TOKEN = process.env.GH_PAT || process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const SLEEP = 25000;
const MAX_RUN_MS = 5.6 * 3600 * 1000;
const FETCH_TIMEOUT = 15000;
const MAX_CONSECUTIVE_FAIL = 12; // 连续失败 12 次（约 5 分钟）就退出，交给 cron 兜底重启

// 主播清单从 streamers.json 读取（bot-control.yml 会通过 TG 命令自动改它）
const CFG = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'streamers.json'), 'utf8'));
const STREAMERS = CFG.longTerm || [];
let TEMP_STREAMERS = CFG.temp || [];


const fs = require('fs');
const path = require('path');
const CFG_PATH = path.join(__dirname, 'streamers.json');

// 把当前清单写回仓库里的 streamers.json，保证录满移除/配额递减不会因重启丢失
async function saveConfig() {
  try {
    const body = JSON.stringify({ _comment: '主播清单配置。改这个文件即可增删录制任务。', longTerm: STREAMERS, temp: TEMP_STREAMERS }, null, 2);
    const url = `https://api.github.com/repos/${REPO}/contents/streamers.json`;
    const headers = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'watchdog' };
    const cur = await fetch(url, { headers });
    const curJson = await cur.json();
    const payload = { message: 'chore: watchdog sync streamers.json', content: Buffer.from(body).toString('base64') };
    if (curJson && curJson.sha) payload.sha = curJson.sha;
    const r = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(payload) });
    console.log('saveConfig ->', r.status);
  } catch (e) {
    console.log('saveConfig err', e.message);
  }
}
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
          await saveConfig();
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