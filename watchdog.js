// 监控用 Actions 自带的 GITHUB_TOKEN（每次运行自动签发、自动失效，不会像个人 token 那样过期连累监控）。
// GITHUB_TOKEN 可以读 runs、可以 dispatch workflow（workflow_dispatch 是 GitHub 官方允许的例外），
// 也能写仓库文件（watchdog.yml 里已给 contents: write）。GH_PAT 只留给 secrets 读取/录制里写回 cookie。
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_PAT;
const REPO = process.env.GITHUB_REPOSITORY;
const SLEEP = 8000; // 8 秒一轮：更快发现开播（平台无明显限流） // 检测间隔：越小开播越快被发现（注意别太快触发平台限流）
const MAX_RUN_MS = 5.6 * 3600 * 1000;
const FETCH_TIMEOUT = 15000;
const MAX_CONSECUTIVE_FAIL = 12; // 连续失败 12 次（约 5 分钟）就退出，交给 cron 兜底重启

// 主播清单从 streamers.json 读取（bot-control.yml 会通过 TG 命令自动改它）
const CFG = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'streamers.json'), 'utf8'));
let STREAMERS = CFG.longTerm || [];
let TEMP_STREAMERS = CFG.temp || [];
// 失效的账号（如 ALT 的 refresh_token 挂了）：不参与分配，等人工恢复后从这里删掉
let DISABLED_ACCOUNTS = (CFG._disabledAccounts || []).map(String);


const fs = require('fs');
const path = require('path');
const CFG_PATH = path.join(__dirname, 'streamers.json');

// 把当前清单写回仓库里的 streamers.json，保证录满移除/配额递减不会因重启丢失
async function saveConfig() {
  try {
    const body = JSON.stringify({ _comment: '主播清单配置。改这个文件即可增删录制任务。', _listMessageId: listMessageId, _ruleMessageId: ruleMessageId, _disabledAccounts: DISABLED_ACCOUNTS, longTerm: STREAMERS, temp: TEMP_STREAMERS }, null, 2);
    const url = `https://api.github.com/repos/${REPO}/contents/streamers.json`;
    const headers = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'watchdog' };
    const cur = await fetchWithTimeout(url, { headers });
    const curJson = await cur.json();
    const payload = { message: 'chore: watchdog sync streamers.json', content: Buffer.from(body).toString('base64') };
    if (curJson && curJson.sha) payload.sha = curJson.sha;
    const r = await fetchWithTimeout(url, { method: 'PUT', headers, body: JSON.stringify(payload) });
    console.log('saveConfig ->', r.status);
  } catch (e) {
    console.log('saveConfig err', e.message);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 自检：主循环超过 3 分钟没心跳就自杀，让 self-dispatch / cron 重新拉起
let lastBeat = Date.now();
// 一轮里串行做的网络收尾（renderList / keepAlive / authHealth / refreshUploads）在网络慢时
// 合计能超过 3 分钟 → 旧阈值 180s 会误判卡死自杀，造成监控空窗漏录。放宽到 10 分钟。
const STALL_MS = 600000;
setInterval(() => {
  const idle = Date.now() - lastBeat;
  if (idle > STALL_MS) {
    console.error('WATCHDOG STALLED for ' + Math.round(idle / 1000) + 's, dispatching replacement then exiting');
    // 退出前先自己派发一个接班实例，别等 cron/guard（空窗越短越好）
    try {
      Promise.race([
        dispatch('watchdog.yml', {}),
        new Promise((_, rej) => setTimeout(() => rej(new Error('dispatch timeout')), 8000)),
      ])
        .catch((e) => console.error('stall dispatch err', e.message))
        .finally(() => process.exit(1));
      setTimeout(() => process.exit(1), 9000);
    } catch (e) {
      process.exit(1);
    }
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

// 硬超时 fetch：undici 的 AbortSignal.timeout 偶发不生效，会导致主循环永久卡死
function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try { ctrl.abort(); } catch (e) {}
  }, ms || FETCH_TIMEOUT);
  return fetch(url, { ...(options || {}), signal: ctrl.signal })
    .then((r) => r)
    .finally(() => clearTimeout(timer));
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
    const items = j.items || [];
    const live = items.find((x) => x.status === 'live');
    // 预约开播（scheduledStartAt 有值且在未来）→ 可以提前启动，避免漏掉开头
    const soon = items.find((x) => {
      const t = x.scheduledStartAt || x.scheduledAt;
      if (!t) return false;
      const ms = new Date(t).getTime() - Date.now();
      return ms > -60000 && ms < 3 * 60000; // 3 分钟内要开播
    });
    return { live: live || null, soon: soon || null, all: items };
  } catch (e) {
    console.log('api err', uid, e.message);
    return { err: e.message };
  }
}

// 全站直播列表（一次请求拿到所有正在直播的直播间）：
// 以前每个主播每 8 秒单独查一次（10 个主播 = 75 req/min），被平台临时 403 封过；
// 现在每轮只查 1 次全站列表，单主播查询降到每 60 秒一次。
async function fetchLiveList() {
  try {
    const map = new Map();
    let cursor = null;
    for (let page = 0; page < 3; page++) {
      const url =
        'https://otobanana.com/api/livestreams?status=live&limit=100' +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const r = await fetchT(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      if (!r.ok) {
        console.log('live list status', r.status);
        return map.size ? map : null;
      }
      const j = await r.json();
      for (const it of j.items || []) if (it && it.streamerId) map.set(it.streamerId, it);
      cursor = j.nextCursor || null;
      if (!cursor) break;
    }
    return map;
  } catch (e) {
    console.log('live list err', e.message);
    return null;
  }
}

// 在常驻循环里直接轮询 Telegram 命令（比 cron 快得多：25 秒一次）
const TG = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = String(process.env.TG_CHAT || '');
let lastUpdateId = 0;

function parseUidFrom(text) {
  const m = String(text || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0] : null;
}

let replyChat = null;
async function tgReply(text) {
  const target = replyChat || TG_CHAT_ID;
  if (!TG || !target) return;
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
  } catch (e) {
    console.log('tgReply err', e.message);
  }
}

// 发一条带按钮的消息，用户点一下就能选
async function sendOptions(uid, name, replyTo) {
  if (!TG) return;
  const kb = {
    inline_keyboard: [
      [
        { text: '🎬 录本场', callback_data: `now|${uid}` },
        { text: '⏭️ 录下一场', callback_data: `next|${uid}` },
      ],
      [
        { text: '📹 本场+下一场（2场）', callback_data: `add|${uid}|2` },
        { text: '📹 录 3 场', callback_data: `add|${uid}|3` },
      ],
      [
        { text: '♾️ 长期录制', callback_data: `long|${uid}` },
        { text: '🗑 删除任务', callback_data: `del|${uid}` },
      ],
      [{ text: '✖️ 取消', callback_data: 'cancel' }],
    ],
  };
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: replyTo || replyChat || TG_CHAT_ID,
        text: `主播：<b>${name}</b>\n要怎么做？`,
        parse_mode: 'HTML',
        reply_markup: kb,
      }),
    });
  } catch (e) {
    console.log('sendOptions err', e.message);
  }
}

async function answerCallback(id, text) {
  if (!TG) return;
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${TG}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: id, text: text || 'ok' }),
    });
  } catch (e) {}
}
// ===== 临时消息工具：除清单外，所有提示/面板用完都自删 =====
async function tgDelete(chatId, msgId) {
  if (!TG || !msgId) return;
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${TG}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: msgId }),
    });
  } catch (e) {}
}

async function sendTemp(chatId, text, delayMs) {
  if (!TG) return;
  try {
    const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const j = await r.json();
    if (j.ok) setTimeout(() => { tgDelete(chatId, j.result.message_id); }, delayMs || 5000);
  } catch (e) {}
}

async function editThenDelete(chatId, msgId, text, delayMs) {
  if (!TG || !msgId) return;
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${TG}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML' }),
    });
  } catch (e) {}
  setTimeout(() => { tgDelete(chatId, msgId); }, delayMs || 4000);
}
// ===== 置顶清单：始终用同一条消息，内容变化时就地编辑，不重发 =====
let listMessageId = (CFG && CFG._listMessageId) || 0;
let ruleMessageId = (CFG && CFG._ruleMessageId) || 0;
let uiView = 'list'; // list=清单页 / manage=管理页；非 list 时清单刷新要停手
let currentLive = {}; // 每轮更新的「谁在播」快照

// 仓库保活：GitHub 对"60 天没有任何 commit"的仓库会自动禁用 scheduled workflows（cron 兜底就没了）。
// 这里每 25 天自动提交一次 heartbeat.json，保证仓库一直处于活跃状态。
async function keepRepoAlive() {
  const DAY = 86400000;
  try {
    let last = 0;
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/contents/heartbeat.json`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' },
    }, 15000);
    if (r.status === 401) await alertGhAuth('keepalive');
    let sha = null;
    if (r.ok) {
      const j = await r.json();
      sha = j.sha;
      try {
        const prev = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
        last = new Date(prev.at || 0).getTime();
      } catch (e) {}
    }
    if (Date.now() - last < 25 * DAY) {
      console.log('[alive] heartbeat fresh (' + Math.round((Date.now() - last) / DAY) + 'd), skip');
      return;
    }
    const body = { at: new Date().toISOString(), note: 'keep scheduled workflows enabled' };
    const payload = {
      message: 'chore: keep-alive heartbeat (prevent 60-day scheduled workflow disable)',
      content: Buffer.from(JSON.stringify(body)).toString('base64'),
    };
    if (sha) payload.sha = sha;
    const put = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/contents/heartbeat.json`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'watchdog' },
      body: JSON.stringify(payload),
    }, 20000);
    console.log('[alive] heartbeat committed:', put.status);
    if (put.status === 401) await alertGhAuth('heartbeat put');
  } catch (e) {
    console.log('[alive] err', e.message);
  }
}
// GitHub token（GH_PAT）失效时：持续 401，无法 dispatch 录制。立刻在群里告警（30 分钟限频），
// 不能等用户自己发现漏录。token 失效没法完全自动换（需要用户的新 token），但发现必须自动。
let lastGhAuthAlertAt = 0;
async function alertGhAuth(where) {
  console.log('[gh-auth] 401 at', where);
  if (Date.now() - lastGhAuthAlertAt < 30 * 60 * 1000) return;
  lastGhAuthAlertAt = Date.now();
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TG_CHAT_ID,
        text: '⚠️ 监控用的 GitHub 令牌失效了（401），现在没法派发录制。请把新的 GitHub token 发给 AI，或更新仓库的 GH_PAT。',
      }),
    }, 15000);
  } catch (e) {
    console.log('gh auth alert err', e.message);
  }
}
// 登录态健康检查：Secret 的 updated_at 就是"最后一次成功刷新写回"的时间。
// refresh_token 30 天过期，所以超过 20 天没更新就该提醒用户重新登录（提前 10 天预警）。
let lastAuthCheckAt = 0;
async function checkAuthHealth(chatId) {
  if (Date.now() - lastAuthCheckAt < 6 * 3600 * 1000) return; // 6 小时查一次足够
  lastAuthCheckAt = Date.now();
  try {
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/secrets`, {
      headers: { Authorization: `Bearer ${process.env.GH_PAT || TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' },
    }, 15000);
    if (r.status === 401) await alertGhAuth('secrets');
    if (!r.ok) return;
    const j = await r.json();
    const names = { OTO_COOKIES: '主账号', OTO_COOKIES_ALT: 'ALT', OTO_COOKIES_ALT2: 'ALT2', OTO_COOKIES_ALT3: 'ALT3' };
    const stale = [];
    for (const s of j.secrets || []) {
      if (!names[s.name]) continue;
      const days = (Date.now() - new Date(s.updated_at).getTime()) / 86400000;
      if (days > 20) stale.push(names[s.name] + '（' + Math.round(days) + '天没刷新）');
    }
    if (stale.length) {
      await sendTemp(chatId, '⚠️ 登录态可能快过期：' + stale.join('、') + '\n请尽快重新登录，否则录制会失败。', 20000);
      console.log('[auth] stale accounts:', stale.join(', '));
    }
  } catch (e) {
    console.log('auth health err', e.message);
  }
}
// 置顶「标签规则」：规则 + 每位主播的可点标签（按 A-Z 排序，随任务列表自动更新）

// 置顶「怎么加录制任务」规则卡：只生成一次，之后只编辑
function buildRulePayload() {
  const text = [
    '<b>📌 怎么加录制任务</b>',
    '',
    '把主播的主页链接发到群里，bot 会回一排按钮让你选：',
    '',
    '🎬 <b>录本场</b> — 只录现在正在播的这一场',
    '⏭️ <b>录下一场</b> — 跳过现在这场，录下一场',
    '📹 <b>本场+下一场(2场)</b> — 连着录 2 场',
    '📹 <b>录 3 场</b> — 连着录 3 场',
    '♾️ <b>长期录制</b> — 以后每场都录',
    '🗑 <b>删除任务</b> — 把这个主播从录制清单里删掉',
    '',
    '其他群命令：',
    '· <code>刷新清单</code> — 立即刷新上面的录制清单',
  ].join('\n');
  return { text };
}
async function renderRuleCard() {
  if (!TG) return;
  const p = buildRulePayload();
  const body = { chat_id: TG_CHAT_ID, text: p.text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (ruleMessageId) {
    try {
      const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, message_id: ruleMessageId }),
      }, 15000);
      const j = await r.json();
      if (j.ok || /message is not modified/i.test(j.description || '')) return;
      if (!/not found|message to edit/i.test(j.description || '')) return;
    } catch (e) {
      return;
    }
  }
  try {
    const r2 = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, 15000);
    const j2 = await r2.json();
    if (j2.ok) {
      ruleMessageId = j2.result.message_id;
      try {
        await fetchWithTimeout(`https://api.telegram.org/bot${TG}/pinChatMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: TG_CHAT_ID, message_id: ruleMessageId, disable_notification: true }),
        }, 15000);
      } catch (e) {}
      try {
        const cur = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
        cur._ruleMessageId = ruleMessageId;
        fs.writeFileSync(CFG_PATH, JSON.stringify(cur, null, 2));
      } catch (e) {}
      console.log('rule card created:', ruleMessageId);
    }
  } catch (e) {
    console.log('rule card err', e.message);
  }
}
// 最近上传到群的录制（从 artifact 列表推断：artifact 名字里带 uid 前8位和 live_id）
let recentUploads = [];
// 「上传中」记录：查正在进行中的录制任务，看它的 Upload to Telegram 步骤是否在跑
// 用户要求：上传到群之后不要显示记录，只有正在上传时才显示
async function refreshRecentUploads() {
  recentUploads = [];
  try {
    const r = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/workflows/record.yml/runs?per_page=6`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' },
    }, 15000);
    const j = await r.json();
    const active = (j.workflow_runs || []).filter((x) => x.status === 'in_progress' || x.status === 'queued');
    if (!active.length) return;
    const all = [...STREAMERS, ...TEMP_STREAMERS];
    for (const run of active.slice(0, 3)) {
      let jobs = null;
      try {
        const jr = await fetchWithTimeout(`https://api.github.com/repos/${REPO}/actions/runs/${run.id}/jobs`, {
          headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' },
        }, 12000);
        jobs = await jr.json();
      } catch (e) {
        continue;
      }
      const rec = (jobs.jobs || []).find((x) => x.name === 'record');
      if (!rec) continue;
      const steps = rec.steps || [];
      const stepName = (steps.find((s) => s.status === 'in_progress') || {}).name || '';
      const up = steps.find((s) => /Upload to Telegram/i.test(s.name));
      const uploading = up && up.status === 'in_progress';
      // 排队中 / 还在录制阶段的任务不放进「处理中」：
      // 它们已经出现在上面的「🔴 正在录制」区，两个区重复显示会让人以为任务不统一。
      if (run.status === 'queued') continue;
      if (/\bRecord\b/i.test(stepName)) continue;
      if (/Setup|Install|Cache|Checkout/i.test(stepName)) continue;
      // 从 run 的显示标题里提取主播名（dispatch 时传的是 streamer_name）
      let who = String(run.display_title || run.name || '')
        .replace(/^\s*record:\s*/i, '')
        .replace(/\s*\[[0-9a-f]{8}\]\s*$/i, '')
        .split('|')[0]
        .trim();
      if (!who || who.length > 24) who = '';
      // 阶段文案：让用户一眼看懂在干什么
      let stage = 'processing';
      let label = '准备中';
      if (uploading) {
        stage = 'upload';
        label = '上传到群里';
      } else if (/Drop silent/i.test(stepName)) {
        label = '检查声音';
      } else if (/Convert|Merge|Compose|Trim/i.test(stepName)) {
        label = '合成视频';
      } else if (/Record/i.test(stepName)) {
        label = '录制中';
      } else if (/Setup|Install|Cache|Checkout/i.test(stepName)) {
        label = '启动中';
      }
      recentUploads.push({ name: who, mb: 0, stage, label });
    }
  } catch (e) {
    console.log('recent uploads err', e.message);
  }
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function buildListPayload() {
  const lines = ['<b>📋 录制清单</b>', ''];
  let idx = 0;
  // 正在录制
  const liveNow = [];
  for (const s of [...STREAMERS, ...TEMP_STREAMERS]) {
    const lv = currentLive[s.uid];
    if (!lv) continue;
    liveNow.push({ s, lv });
  }
  if (liveNow.length) {
    lines.push(`<b>🔴 正在录制 ${liveNow.length}</b>`);
    for (const it of liveNow) {
      idx++;
      const t = String(it.lv.title || '').slice(0, 20);
      lines.push(`  ${idx}. ${it.s.name}${t ? ' · ' + t : ''}`);
    }
    lines.push('');
  }
  // 长期（按名字排序）
  const longs = [...STREAMERS].sort((a, b) => String(a.name).localeCompare(String(b.name), 'ja'));
  lines.push(`<b>♾️ 长期 ${longs.length}</b>`);
  if (!longs.length) lines.push('  —');
  for (const s of longs) {
    idx++;
    lines.push(`  ${idx}. ${s.name}`);
  }
  lines.push('');
  // 临时（剩余场次多的在前）
  const temps = [...TEMP_STREAMERS].sort((a, b) => (b.remainStreams || 0) - (a.remainStreams || 0));
  lines.push(`<b>⏰ 临时 ${temps.length}</b>`);
  if (!temps.length) lines.push('  —');
  for (const s of temps) {
    idx++;
    lines.push(`  ${idx}. ${s.name} · 剩${s.remainStreams}场`);
  }
  // 正在上传/处理中才显示（传完之后就不显示）
  if (recentUploads.length) {
    lines.push('');
    const upCount = recentUploads.filter((x) => x.stage === 'upload').length;
    if (upCount) lines.push(`<b>📤 正在上传到群里 ${upCount}</b>`);
    else lines.push('<b>⚙️ 处理中</b>');
    for (const u of recentUploads) {
      const who = u.name ? u.name + ' · ' : '';
      lines.push(`  · ${who}${u.label || '处理中'}`);
    }
  }
  const rows = [[{ text: '⚙️ 管理', callback_data: 'manage' }, { text: '🔄 刷新', callback_data: 'refresh' }]];
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

function buildManagePayload() {
  const lines = ['<b>⚙️ 管理任务</b>', '', '点编号对应的按钮可以删除：', ''];
  const all = [];
  let idx = 0;
  for (const s of STREAMERS) { idx++; all.push({ ...s, kind: 'long', no: idx }); lines.push(`${idx}. ${s.name}　<code>长期</code>`); }
  for (const s of TEMP_STREAMERS) { idx++; all.push({ ...s, kind: 'temp', no: idx }); lines.push(`${idx}. ${s.name}　<code>临时·剩${s.remainStreams}场</code>`); }
  if (!all.length) lines.push('（当前没有任务）');
  const rows = [];
  for (let i = 0; i < all.length; i += 4) {
    rows.push(all.slice(i, i + 4).map((s) => ({ text: String(s.no), callback_data: `delask|${s.uid}` })));
  }
  rows.push([{ text: '↩️ 返回清单', callback_data: 'refresh' }]);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}


let lastListText = '';
let listFailStreak = 0;
let lastListAlertAt = 0;
async function renderList(force) {
  if (!TG) return;
  const payload = buildListPayload();
  // 内容没变就不打 Telegram（原来每 8 秒 edit 一次，网络抖动时刷屏"清单刷新失败"）
  if (!force && payload.text === lastListText) return;
  const body = { chat_id: TG_CHAT_ID, text: payload.text, parse_mode: 'HTML', reply_markup: payload.reply_markup, disable_web_page_preview: true };
  // 已有清单消息时：只就地编辑，失败就跳过（绝不新发，避免群里出现多条清单）
  if (listMessageId) {
    let lastDesc = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/editMessageText`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, message_id: listMessageId }),
        });
        const j = await r.json();
        if (j.ok || /message is not modified/i.test(j.description || '')) {
          lastListText = payload.text;
          listFailStreak = 0;
          return;
        }
        lastDesc = j.description || '';
        console.log(`edit list failed (attempt ${attempt}):`, lastDesc);
        // 只有"消息不存在/被删"才允许重建；其它错误重试
        if (/not found|message to edit/i.test(lastDesc)) break;
        await sleep(1500 * attempt);
      } catch (e) {
        lastDesc = String(e.message || e);
        console.log(`edit list err (attempt ${attempt}):`, lastDesc);
        await sleep(1500 * attempt);
      }
    }
    if (!/not found|message to edit/i.test(lastDesc)) {
      // 偶发网络失败（fetch failed）静默重试即可；连续失败且隔了 30 分钟才提醒一次，避免刷屏
      listFailStreak++;
      console.log('list refresh failed streak =', listFailStreak, 'lastErr =', String(lastDesc).slice(0, 120));
      if (listFailStreak >= 5 && Date.now() - lastListAlertAt > 30 * 60 * 1000) {
        lastListAlertAt = Date.now();
        try { await sendTemp(TG_CHAT_ID, '⚠️ 清单已有一阵刷不出来了，我会继续重试（' + String(lastDesc).slice(0, 60) + '）', 8000); } catch (e2) {}
      }
      return;
    }
  }
  try {
    const r2 = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j2 = await r2.json();
    if (j2.ok) {
      lastListText = payload.text;
      listFailStreak = 0;
      listMessageId = j2.result.message_id;
      try {
        await fetchWithTimeout(`https://api.telegram.org/bot${TG}/pinChatMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: TG_CHAT_ID, message_id: listMessageId, disable_notification: true }),
        });
      } catch (e) {}
      // 记录消息 id，重启后还能继续编辑同一条
      try {
        const p2 = CFG_PATH;
        const cur = JSON.parse(fs.readFileSync(p2, 'utf8'));
        cur._listMessageId = listMessageId;
        fs.writeFileSync(p2, JSON.stringify(cur, null, 2));
        saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
      } catch (e) {}
    } else {
      console.log('send list failed:', j2.description);
    }
  } catch (e) {
    console.log('renderList err', e.message);
  }
}
// 生成可点的标签：名字去 emoji → 空则用 username → 再空用 uid 前8位
function makeTag(name, username, uid) {
  const text = String(name || '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 20);
  if (text) return text;
  if (username) return String(username).replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 20) || String(uid || '').slice(0, 8);
  return String(uid || '').slice(0, 8);
}

// 拿主播的 name + username（username 用于全 emoji 名字的标签兜底）
async function fetchStreamerInfo(uid) {
  let name = '';
  let username = '';
  try {
    const r = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${uid}`, { headers: { Accept: 'application/json' } }, 10000);
    const j = await r.json();
    const live = (j.items || []).find((x) => x.status === 'live');
    if (live && live.streamerName) name = live.streamerName;
  } catch (e) {}
  try {
    const r2 = await fetchWithTimeout(`https://otobanana.com/api/users/${uid}/`, { headers: { Accept: 'application/json' } }, 10000);
    const u = await r2.json();
    if (!name) name = u.name || '';
    username = u.username || u.nameId || '';
  } catch (e) {}
  if (!name) name = String(uid).slice(0, 8);
  return { name, username, tag: makeTag(name, username, uid) };
}
async function fetchStreamerName(uid) {
  try {
    const r = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${uid}`, { headers: { Accept: 'application/json' } });
    const j = await r.json();
    const live = (j.items || []).find((x) => x.status === 'live');
    if (live && live.streamerName) return live.streamerName;
  } catch (e) {}
  try {
    const r2 = await fetchWithTimeout(`https://otobanana.com/api/users/${uid}/`, { headers: { Accept: 'application/json' } });
    const u = await r2.json();
    return u.name || uid.slice(0, 8);
  } catch (e) {
    return uid.slice(0, 8);
  }
}

// 用户可能发「主播主页链接」也可能发「直播间链接」，两者 URL 里都只有一个 uuid。
// 直播间的 uuid 是 live id，不是主播 uid；以前直接当 uid 用 → API 404 → 名字退化成 id 前 8 位，
// 配置里就出现 "75a5e0c9" 这种假主播。这里统一解析成真正的主播 uid。
async function resolveStreamerUid(uuid) {
  if (!uuid) return null;
  try {
    const r = await fetchWithTimeout(`https://otobanana.com/api/users/${uuid}/`, { headers: { Accept: 'application/json' } }, 10000);
    if (r.ok) {
      const u = await r.json();
      if (u && !u.error) return { uid: uuid, name: u.name || '', username: u.username || u.nameId || '' };
    }
  } catch (e) {}
  try {
    const r = await fetchWithTimeout(`https://otobanana.com/api/livestreams/${uuid}`, { headers: { Accept: 'application/json' } }, 10000);
    if (r.ok) {
      const j = await r.json();
      const host = j && j.host;
      if (host && host.id) return { uid: host.id, name: host.name || '', username: host.username || '' };
    }
  } catch (e) {}
  return null;
}

async function checkBotCommands(longPoll) {
  if (!TG) return;
  try {
    const url = longPoll
      ? `https://api.telegram.org/bot${TG}/getUpdates?timeout=25&limit=20&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D` + (lastUpdateId ? `&offset=${lastUpdateId + 1}` : '')
      : `https://api.telegram.org/bot${TG}/getUpdates?timeout=0&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D` + (lastUpdateId ? `&offset=${lastUpdateId + 1}` : '');
    const r = await fetchWithTimeout(url, {}, longPoll ? 40000 : FETCH_TIMEOUT);
    const j = await r.json();
    if (!j.ok) {
      // Telegram 返回错误要可见，不能静默（否则用户以为机器人没反应）
      const desc = String(j.description || '');
      if (!/Conflict|terminated by other/i.test(desc)) console.log('[bot] getUpdates failed:', desc);
      return;
    }
    if ((j.result || []).length) console.log('[bot] got', j.result.length, 'updates, lastId=', lastUpdateId);
    for (const u of j.result || []) {
      lastUpdateId = Math.max(lastUpdateId, u.update_id);
      // 按钮点击
      const cq = u.callback_query;
      if (cq) {
        const data = String(cq.data || '');
        console.log("[bot] callback:", data);
        const seg0 = data.split('|');
        const action0 = seg0[0];
        // 兜底：任何未识别的动作都立刻回一句，绝不静默跳过
        const KNOWN_ACTIONS = ['manage', 'now', 'next', 'add', 'long', 'del', 'delask', 'refresh', 'cancel'];
        if (!KNOWN_ACTIONS.includes(action0) && !KNOWN_ACTIONS.includes(data)) {
          console.log('[bot] unknown action:', data);
          await answerCallback(cq.id, '未识别操作: ' + action0);
          continue;
        }
        const fromChat = (cq.message && cq.message.chat) || {};
        replyChat = fromChat.id || TG_CHAT_ID;
        const cqMessageId = cq.message && cq.message.message_id;
        const dropMsg = async () => {
          if (!cqMessageId) return;
          try { await fetchWithTimeout(`https://api.telegram.org/bot${TG}/deleteMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: replyChat, message_id: cqMessageId }) }); } catch (e) {}
        };
        if (action0 === 'manage') {
          uiView = 'manage';
          try {
            const mp = buildManagePayload();
            const targetChat = replyChat || TG_CHAT_ID;
            console.log('[bot] manage: chat=' + targetChat + ' msgId=' + cqMessageId + ' rows=' + mp.reply_markup.inline_keyboard.length);
            let done = false;
            if (cqMessageId) {
              const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/editMessageText`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: targetChat, message_id: cqMessageId, text: mp.text, parse_mode: 'HTML', reply_markup: mp.reply_markup }),
              });
              const j = await r.json();
              console.log('[bot] edit ok=' + j.ok + ' ' + (j.description || ''));
              done = !!j.ok;
            }
            if (!done) {
              const r2 = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: targetChat, text: mp.text, parse_mode: 'HTML', reply_markup: mp.reply_markup }),
              });
              const j2 = await r2.json();
              console.log('[bot] send ok=' + j2.ok + ' ' + (j2.description || ''));
            }
          } catch (e) {
            console.log('[bot] manage err:', e.message);
          }
          await answerCallback(cq.id, '管理');
          continue;
        }
        if (action0 === 'now' || action0 === 'next') {
          // now = 录本场（含当前正在播的这场）；next = 录下一场（跳过当前这场）
          const nuid = seg0[1];
          const nname = await fetchStreamerName(nuid);
          const isNext = action0 === 'next';
          // 当前这场是不是在播
          let curLive = null;
          try {
            const lr = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${nuid}`, { headers: { Accept: 'application/json' } });
            const lj = await lr.json();
            curLive = (lj.items || []).find((x) => x.status === 'live') || null;
          } catch (e) {}
          if (curLive) currentLive[nuid] = curLive; // 立刻生效
          let ex = TEMP_STREAMERS.find((s) => s.uid === nuid);
          if (!ex) {
            ex = { uid: nuid, name: nname, tag: ntag || makeTag(nname, '', nuid), useAlt: '1', flexible: true, remainStreams: 1 };
            TEMP_STREAMERS.push(ex);
          } else {
            // "录本场"/"录下一场"都是只录 1 场，用覆盖而不是累加
            ex.remainStreams = 1;
          }
          if (isNext && curLive) {
            // 跳过当前这场
            ex.ignoreIds = [...(ex.ignoreIds || []), curLive.id];
          }
          if (!isNext && !curLive) {
            // 本场没在播，就等下一场（不加 ignore）
          }
          await saveConfig();
          uiView = 'list';
          // 加完任务立刻刷新清单，别等下一轮
          try { await renderList(); } catch (e) { console.log('renderList after now/next err', e.message); }
          const msg = isNext
            ? `✅ ${nname}：跳过当前${curLive ? '这场' : '（没在播）'}，下一场开始录`
            : `✅ ${nname}：${curLive ? '现在这场' : '下一场'}开始录`;
          try { await editThenDelete(replyChat || TG_CHAT_ID, cqMessageId, msg, 3000); } catch (e) {}
          await answerCallback(cq.id, isNext ? '已设置下一场' : '已设置本场');
          continue;
        }
        if (action0 === 'add') {
          // 临时录制：add|uid|场次
          const auid = seg0[1];
          const an = Math.max(1, parseInt(seg0[2] || '1', 10) || 1);
          if (!auid) { await answerCallback(cq.id, '参数丢失'); continue; }
          let aname = auid.slice(0, 8);
          let atag = '';
          try { const ai = await fetchStreamerInfo(auid); aname = ai.name; atag = ai.tag; } catch (e) {}
          // 引用了当前在播场次就记录，避免重复派发同一场
          let cur = null;
          try {
            const lr = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${auid}`, { headers: { Accept: 'application/json' } }, 10000);
            const lj = await lr.json();
            cur = (lj.items || []).find((x) => x.status === 'live') || null;
          } catch (e) {}
          if (cur) currentLive[auid] = cur; // 立刻生效，清单马上显示"正在录制"
          let ex = TEMP_STREAMERS.find((s) => s.uid === auid);
          if (!ex) {
            ex = { uid: auid, name: aname, tag: atag || makeTag(aname, '', auid), useAlt: '1', flexible: true, remainStreams: an };
            TEMP_STREAMERS.push(ex);
          } else {
            ex.remainStreams = (ex.remainStreams || 0) + an;
          }
          await saveConfig();
          uiView = 'list';
          try { await renderList(); } catch (e) { console.log('renderList after add err', e.message); }
          const amsg = `✅ 临时录制：${aname}，录 ${an} 场${cur ? '（含当前这场）' : ''}`;
          try { await editThenDelete(replyChat || TG_CHAT_ID, cqMessageId, amsg, 3000); } catch (e) {}
          await answerCallback(cq.id, '已添加 ' + an + ' 场');
          continue;
        }
        if (action0 === 'long') {
          const luid = seg0[1];
          if (!luid) { await answerCallback(cq.id, '参数丢失'); continue; }
          let lname = luid.slice(0, 8);
          let ltag = '';
          try { const li = await fetchStreamerInfo(luid); lname = li.name; ltag = li.tag; } catch (e) {}
          if (!STREAMERS.find((s) => s.uid === luid)) {
            STREAMERS.push({ uid: luid, name: lname, tag: ltag || makeTag(lname, '', luid), useAlt: '0' });
          }
          // 如果之前是临时任务，转长期时移除临时条目
          TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== luid);
          await saveConfig();
          uiView = 'list';
          try { await renderList(); } catch (e) {}
          try { await editThenDelete(replyChat || TG_CHAT_ID, cqMessageId, `✅ 长期录制：${lname}（每场都录）`, 3000); } catch (e) {}
          await answerCallback(cq.id, '已设为长期');
          continue;
        }
        if (action0 === 'del') {
          const duid = seg0[1];
          if (!duid) { await answerCallback(cq.id, '参数丢失'); continue; }
          let dname = duid.slice(0, 8);
          try { dname = await fetchStreamerName(duid); } catch (e) {}
          const before = STREAMERS.length + TEMP_STREAMERS.length;
          STREAMERS = STREAMERS.filter((s) => s.uid !== duid);
          TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== duid);
          const removed = before - (STREAMERS.length + TEMP_STREAMERS.length);
          await saveConfig();
          uiView = 'list';
          try { await renderList(); } catch (e) {}
          try { await editThenDelete(replyChat || TG_CHAT_ID, cqMessageId, `🗑 已删除：${dname}（${removed} 个任务）`, 3000); } catch (e) {}
          await answerCallback(cq.id, '已删除');
          continue;
        }
        if (data === 'cancel') {
          await answerCallback(cq.id, '已取消');
          try { await dropMsg(); } catch (e) {}
          continue;
        }
        if (action0 === 'delask') {
          // 二次确认，避免清单里误点删除
          const cuid0 = seg0[1];
          const nm = await fetchStreamerName(cuid0);
          const kb = { inline_keyboard: [[{ text: '✅ 确认删除', callback_data: `del|${cuid0}` }, { text: '✖️ 取消', callback_data: 'cancel' }]] };
          try {
            await fetchWithTimeout(`https://api.telegram.org/bot${TG}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: replyChat || TG_CHAT_ID, text: `确定删除 <b>${nm}</b> 的全部录制任务？`, parse_mode: 'HTML', reply_markup: kb }),
            });
          } catch (e) {}
          await answerCallback(cq.id, '请确认');
          continue;
        }
        if (data === 'refresh') {
          // 真刷新：先重新查一遍"谁在播"，别用上一轮的旧快照
          try {
            const allR = [...STREAMERS, ...TEMP_STREAMERS];
            const fres = await Promise.all(
              allR.map(async (s) => {
                try {
                  const rr = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${s.uid}`, { headers: { Accept: 'application/json' } }, 10000);
                  const jj = await rr.json();
                  return { uid: s.uid, live: (jj.items || []).find((x) => x.status === 'live') || null };
                } catch (e) {
                  return { uid: s.uid, live: null, err: true };
                }
              })
            );
            const next = {};
            for (const f of fres) {
              if (f.err) continue; // 查询失败的保留旧值，别把正在录的抹掉
              next[f.uid] = f.live;
            }
            currentLive = { ...currentLive, ...next };
            await refreshRecentUploads();
          } catch (e) {
            console.log('refresh snapshot err', e.message);
          }
          uiView = 'list';
          // 就地编辑置顶那条清单（不是被点的按钮消息）
          const lp = buildListPayload();
          const targetId = listMessageId || cqMessageId;
          try {
            const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/editMessageText`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: replyChat || TG_CHAT_ID, message_id: targetId, text: lp.text, parse_mode: 'HTML', reply_markup: lp.reply_markup, disable_web_page_preview: true }),
            });
            const j = await r.json();
            if (!j.ok && !/not modified/i.test(j.description || '')) {
              console.log('edit list from button failed:', j.description);
              await renderList(true);
            }
          } catch (e) {
            console.log('edit list from button err', e.message);
            await renderList(true);
          }
          {
            const t2 = new Date();
            const hms = String(t2.getHours()).padStart(2, '0') + ':' + String(t2.getMinutes()).padStart(2, '0') + ':' + String(t2.getSeconds()).padStart(2, '0');
            await answerCallback(cq.id, '已刷新 ' + hms);
          }
          continue;
        }
        if (data === 'cancel') {
          await answerCallback(cq.id, '已取消');
          await dropMsg();
          continue;
        }
        const seg = data.split('|');
        // aliases kept for legacy branches
        const action = seg[0];
        const cuid = seg[1];
        if (!cuid) { await answerCallback(cq.id, '数据异常'); continue; }
        const cname = await fetchStreamerName(cuid);
        let note = '';
        if (action === 'add' || action === 'skip') {
          const n = parseInt(seg[2] || '1', 10) || 1;
          let skipIds = [];
          if (action === 'skip') {
            try {
              const lr = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${cuid}`, { headers: { Accept: 'application/json' } });
              const lj = await lr.json();
              const live = (lj.items || []).find((x) => x.status === 'live');
              if (live) skipIds = [live.id];
            } catch (e) {}
          }
          const ex = TEMP_STREAMERS.find((s) => s.uid === cuid);
          if (ex) {
            ex.remainStreams += n;
            if (skipIds.length) ex.ignoreIds = skipIds;
            note = `${cname} 场次 +${n}，共 ${ex.remainStreams} 场`;
          } else {
            const e = { uid: cuid, name: cname, useAlt: '1', flexible: true, remainStreams: n };
            if (skipIds.length) e.ignoreIds = skipIds;
            TEMP_STREAMERS.push(e);
            note = `临时录制：${cname}，录 ${n} 场${skipIds.length ? '（跳过当前场）' : ''}`;
          }
        } else if (action === 'long') {
          if (STREAMERS.some((s) => s.uid === cuid)) {
            note = `${cname} 已在长期列表`;
          } else {
            STREAMERS.push({ uid: cuid, name: cname, useAlt: '0', flexible: true });
            note = `长期录制：${cname}`;
          }
        } else if (action === 'del') {
          const before = STREAMERS.length + TEMP_STREAMERS.length;
          STREAMERS = STREAMERS.filter((s) => s.uid !== cuid);
          TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== cuid);
          note = STREAMERS.length + TEMP_STREAMERS.length === before ? `${cname} 不在列表里` : `已删除 ${cname} 的全部任务`;
        }
        saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
        uiView = 'list';
        await answerCallback(cq.id, '完成');
        await tgReply('✅ ' + note);
          await renderList();
        await dropMsg();
        continue;
      }

      const msg = u.message || {};
      const chat0 = msg.chat || {};
      const isPrivate = chat0.type === 'private';
      const replyTo = isPrivate ? chat0.id : TG_CHAT_ID;
      replyChat = replyTo;
      const cleanUp = async () => {
        if (isPrivate) return;
        try { await fetchWithTimeout(`https://api.telegram.org/bot${TG}/deleteMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat0.id, message_id: msg.message_id }) }); } catch (e) {}
      };
      if (!isPrivate && TG_CHAT_ID && String(chat0.id) !== TG_CHAT_ID) continue;
      const text = (msg.text || '').trim();
      if (!text) continue;
      // 简单命令
      if (/^\/list/i.test(text)) {
        const lines = ['<b>长期</b>: ' + (STREAMERS.map((s) => s.name).join('、') || '空'), '<b>临时</b>: ' + (TEMP_STREAMERS.map((s) => `${s.name}(${s.remainStreams})`).join('、') || '空')];
        await tgReply(lines.join('\n'));
        continue;
      }
      if (/^\/del/i.test(text)) {
        const arg = text.replace(/^\/del\s*/i, '').trim().toLowerCase();
        if (!arg) { await tgReply('要删谁？发 /del 名字'); continue; }
        const bid = parseUidFrom(arg);
        const b = STREAMERS.length + TEMP_STREAMERS.length;
        for (let i = STREAMERS.length - 1; i >= 0; i--) {
          if (bid ? STREAMERS[i].uid === bid : String(STREAMERS[i].name).toLowerCase() === arg) STREAMERS.splice(i, 1);
        }
        for (let i = TEMP_STREAMERS.length - 1; i >= 0; i--) {
          if (bid ? TEMP_STREAMERS[i].uid === bid : String(TEMP_STREAMERS[i].name).toLowerCase() === arg) TEMP_STREAMERS.splice(i, 1);
        }
        if (STREAMERS.length + TEMP_STREAMERS.length === b) { await tgReply('没找到 ' + arg); continue; }
        saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
        await tgReply('🗑 已删除 ' + arg);
        continue;
      }
      // 手动刷新清单（群里直接说就行）
      if (/刷新|更新|重刷/.test(text) && /清单|列表/.test(text)) {
        await renderList();
        await tgReply('✅ 已刷新清单');
        continue;
      }
      // 只有带主播链接（uuid）的消息才当任务处理；普通聊天既不要回复也不要删
      if (!parseUidFrom(text)) continue;
      // 自然语言：带链接或 uid 就加任务
      let uid = parseUidFrom(text);
      // 链接里的 uuid 可能是主播 uid，也可能是直播间 live id，先解析清楚
      let resolved = uid ? await resolveStreamerUid(uid) : null;
      if (resolved && resolved.uid) uid = resolved.uid;
      // 只发了链接（没带任何指令词）→ 弹按钮让用户选
      const hasHint = /长期|一直|每次都|以后都|永久|本场不录|这场不录|当前不录|下一场|下场|下次开播|改成|调整为|剩\s*\d+\s*场|\d+\s*场/.test(text);
      if (!hasHint) {
        if (!resolved) {
          await tgReply('❌ 没认出这个主播，请发主播主页或正在直播的链接再试一次');
          await cleanUp();
          continue;
        }
        const optsName = resolved.name || (await fetchStreamerName(uid));
        await sendOptions(uid, optsName, replyChat || TG_CHAT_ID);
        await cleanUp();
        continue;
      }
      if (!uid) continue;
      if (!resolved) {
        // 以前这里会静默把 id 前 8 位当名字写进配置，群里就变成"主播：75a5e0c9"
        await tgReply('❌ 没认出这个主播，请发主播主页或正在直播的链接再试一次');
        continue;
      }
      // 改场次：带链接/uid 且说"改成N场 / 剩N场"
      const mChange = text.match(/改成\s*(\d+)\s*场|改\s*(\d+)\s*场|剩\s*(\d+)\s*场|调整为\s*(\d+)\s*场/);
      if (mChange) {
        const nn = parseInt(mChange[1] || mChange[2] || mChange[3] || mChange[4], 10);
        const ex = TEMP_STREAMERS.find((s) => s.uid === uid);
        if (ex && nn >= 0) {
          ex.remainStreams = nn;
          if (nn === 0) {
            TEMP_STREAMERS = TEMP_STREAMERS.filter((s) => s.uid !== uid);
            saveConfig().catch((e) => console.log('saveConfig bg err', e.message));
            await tgReply(`✅ ${ex.name} 场次改为 0，任务已移除`);
          } else {
            saveConfig().catch((e) => console.log('saveConfig bg err', e.message));
            await tgReply(`✅ ${ex.name} 剩余场次改为 ${nn} 场`);
          }
        } else if (ex) {
          await tgReply('场次要 >= 0');
        } else {
          await tgReply('这个主播不在临时列表（长期任务不需要场次）');
        }
        continue;
      }

      const isLong = /长期|一直|每次都|以后都|永久/.test(text);
      const skipCurrent = /本场不录|这场不录|当前不录|下一场|下场|下次开播/.test(text);
      const mNum = text.match(/(\d+)\s*场/);
      const n = mNum ? Math.max(1, parseInt(mNum[1], 10)) : 1;
      const name = await fetchStreamerName(uid);
      let skipIds = [];
      if (skipCurrent) {
        try {
          const lr = await fetchWithTimeout(`https://otobanana.com/api/livestreams?streamerId=${uid}`, { headers: { Accept: 'application/json' } });
          const lj = await lr.json();
          const live = (lj.items || []).find((x) => x.status === 'live');
          if (live) skipIds = [live.id];
        } catch (e) {}
      }
      if (isLong) {
        if (STREAMERS.some((s) => s.uid === uid)) { await tgReply('已经在长期列表：' + name); continue; }
        const e = { uid, name, useAlt: '0', flexible: true };
        if (skipIds.length) e.ignoreIds = skipIds;
        STREAMERS.push(e);
        saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
        await tgReply(`✅ 长期录制：${name}${skipIds.length ? '（跳过当前场）' : ''}`);
      } else {
        const ex = TEMP_STREAMERS.find((s) => s.uid === uid);
        if (ex) {
          ex.remainStreams += n;
          saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
          await tgReply(`✅ ${name} 场次 +${n}，共 ${ex.remainStreams} 场`);
        } else {
          const e = { uid, name, useAlt: '1', flexible: true, remainStreams: n };
          if (skipIds.length) e.ignoreIds = skipIds;
          TEMP_STREAMERS.push(e);
          saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
          await tgReply(`✅ 临时录制：${name} 录 ${n} 场${skipIds.length ? '（跳过当前场）' : ''}`);
        }
      }
    }
  } catch (e) {
    if (e.name !== 'TimeoutError') console.log('bot poll err', e.message);
  }
}
// 正在录制的 live_id 集合（record.yml 的 run-name 末尾带 [前8位]）。
// 用途：watchdog 重启后内存里的 seen 清空，如果没有这层保护，会把正在录的场次再派一遍，
// 两场同主播/同账号互踢 → 两边都掉登录。用户也说过"我以为没录，又加了一次"。
let activeShortsCache = new Set();
let activeOwnersCache = {}; // { '0'|'1'|'2': 主播名 } —— 正在录制的任务占用了哪个账号
let activeRunsCache = []; // [{ id, who, alt }] —— 正在录制的 run，供"优先主播抢占账号"用
let activeShortsAt = 0;
async function fetchActiveLiveShorts() {
  try {
    const r = await fetchWithTimeout(
      `https://api.github.com/repos/${REPO}/actions/workflows/record.yml/runs?per_page=20`,
      { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' } },
      10000
    );
    const j = await r.json();
    const out = new Set();
    const owners = {};
    const runs = [];
    for (const w of j.workflow_runs || []) {
      if (!['in_progress', 'queued', 'pending', 'waiting'].includes(w.status)) continue;
      const title = String(w.display_title || w.name || '');
      const m = title.match(/\[([0-9a-f]{8})\]/i);
      if (m) out.add(m[1].toLowerCase());
      const u = title.match(/\[u(\d)\]/);
      const who = title.replace(/\s*\[[0-9a-f]{8}\]\s*\[u\d\]\s*$/i, '').replace(/\s*\[[^\]]*\]\s*$/g, '').trim() || '录制中';
      if (u) owners[u[1]] = who;
      runs.push({ id: w.id, who, alt: u ? u[1] : null });
    }
    activeOwnersCache = owners;
    activeRunsCache = runs;
    return out;
  } catch (e) {
    console.log('active record runs check err', e.message);
    return null;
  }
}
async function isLiveAlreadyRecording(liveId) {
  const short = String(liveId || '').slice(0, 8).toLowerCase();
  if (!short) return false;
  if (Date.now() - activeShortsAt > 30000) {
    const s = await fetchActiveLiveShorts();
    if (s) { activeShortsCache = s; activeShortsAt = Date.now(); }
  }
  if (activeShortsCache.has(short)) return true;
  // 缓存可能是 30 秒前的，派发前再确认一次，避免同一轮内重复
  const fresh = await fetchActiveLiveShorts();
  if (fresh) { activeShortsCache = fresh; activeShortsAt = Date.now(); }
  return activeShortsCache.has(short);
}

// 优先主播（如 かも）开播但没有空闲账号时：取消一条正在录的临时任务，把账号腾出来。
// 用户原话：「开播了如果账号不够停止当前录制，必须开播第一时间录 かも」。
async function preemptOne(accountOwner) {
  try {
    const fresh = await fetchActiveLiveShorts();
    if (fresh) { activeShortsCache = fresh; activeShortsAt = Date.now(); }
  } catch (e) {}
  const longNames = new Set(STREAMERS.map((x) => String(x.name)));
  let victim = null;
  for (const r of activeRunsCache) {
    if (r.alt === null) continue;
    if (longNames.has(r.who)) continue; // 先优先抢临时主播
    if (!TEMP_STREAMERS.some((t) => String(t.name) === r.who)) continue;
    victim = r;
    break;
  }
  // 没有临时录制可抢时，为了「かも 每次开播必须录」，退而抢占非 priority 的主播（别的长期主播）
  if (!victim) {
    const priorityNames = new Set([...STREAMERS, ...TEMP_STREAMERS].filter((x) => x.priority).map((x) => String(x.name)));
    for (const r of activeRunsCache) {
      if (r.alt === null) continue;
      if (priorityNames.has(r.who)) continue; // 优先级主播之间不互相抢
      victim = r;
      break;
    }
  }
  if (!victim) return null;
  console.log('PREEMPT for priority: cancel', victim.who, 'run', victim.id, 'account', victim.alt);
  try {
    const r = await fetchWithTimeout(
      `https://api.github.com/repos/${REPO}/actions/runs/${victim.id}/cancel`,
      { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' } },
      15000
    );
    console.log('PREEMPT cancel status', r.status);
  } catch (e) {
    console.log('PREEMPT cancel err', e.message);
    return null;
  }
  // cancel 是异步的，等 concurrency 释放再派发，否则新任务会排队
  for (let i = 0; i < 8; i++) {
    await sleep(5000);
    const s = await fetchActiveLiveShorts();
    if (s) { activeShortsCache = s; activeShortsAt = Date.now(); }
    if (!activeRunsCache.some((x) => x.id === victim.id)) break;
  }
  if (accountOwner[victim.alt]) accountOwner[victim.alt] = null;
  return victim.alt;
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
    if (r.status === 401) await alertGhAuth('dispatch ' + workflow);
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

  // bot 命令：独立长轮询循环（学 Withny 的做法）
  // timeout=25 让 Telegram 挂着等，消息一来立刻返回 → 点击秒级响应，且不受主循环阻塞影响
  (async () => {
    for (;;) {
      try {
        await checkBotCommands(true);
      } catch (e) {
        if (!/aborted|timeout/i.test(String(e.message || ''))) console.log('bot long-poll err', e.message);
        await sleep(1500);
      }
    }
  })();
  // 单实例保护：新实例启动时若还有旧实例在跑，等它退出再干活
  // 注意：等待期间也要响应 bot 命令，否则用户点按钮会觉得"没反应"
  const MY_RUN_ID = process.env.GITHUB_RUN_ID || '';
  if (MY_RUN_ID) {
    for (let w = 0; w < 12; w++) {
      let others = [];
      try {
        await checkBotCommands();
      } catch (e) {}
      try {
        const rr = await fetchWithTimeout(
          `https://api.github.com/repos/${REPO}/actions/workflows/watchdog.yml/runs?per_page=10&status=in_progress`,
          { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'watchdog' } },
          15000
        );
        const jj = await rr.json();
        others = (jj.workflow_runs || []).filter((r) => String(r.id) !== String(MY_RUN_ID));
      } catch (e) {
        console.log('instance check err', e.message);
      }
      if (!others.length) {
        console.log('no other watchdog instance running, proceed');
        break;
      }
      console.log(`waiting for ${others.length} old instance(s) to stop:`, others.map((r) => r.id).join(','));
      await sleep(15000);
    }
  }

  // 一次性清理：删掉历史上自动生成的「视频标签规则」消息（该功能已移除）
  // 这些是历史上标签表用过的消息号，逐个尝试删除，不存在就算了
  for (const legacyId of [193, 199, 204, 123, 191]) {
    try {
      const r = await fetchWithTimeout(`https://api.telegram.org/bot${TG}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: TG_CHAT_ID, message_id: legacyId }),
      }, 15000);
      const j = await r.json();
      console.log('[cleanup] delete', legacyId, j.ok ? 'ok' : (j.description || 'fail'));
    } catch (e) {}
  }
  console.log('watchdog start', new Date().toISOString(), 'monitoring', STREAMERS.length);
  // 启动时把置顶清单刷出来（已有则就地编辑）
  try { await renderList(); } catch (e) { console.log('initial renderList err', e.message); }
  try { await renderRuleCard(); } catch (e) { console.log('initial renderRuleCard err', e.message); }

  while (Date.now() - start < MAX_RUN_MS) {
    rounds++;
    let roundOk = false;
    lastBeat = Date.now();


    // 先查一遍所有主播的当前状态（并发，避免串行拖慢主循环导致按钮响应卡顿）
    const liveMap = {};
    // 账号占用表必须先声明：预热分支在下面就要读它（之前声明在后面 → 一预热就 ReferenceError 崩掉主循环）
    const accountOwner = { '0': null, '1': null, '2': null, '3': null };// four accounts
    // 重启后内存里的占用表是空的：用"正在录制的 run"（run-name 带 [uN]）把占用恢复回来，
    // 否则两个灵活主播可能被分到同一个账号 → 同账号互踢 + refresh_token 竞态 401。
    if (Date.now() - activeShortsAt > 30000) {
      const s = await fetchActiveLiveShorts();
      if (s) activeShortsAt = Date.now();
    }
    for (const [alt, owner] of Object.entries(activeOwnersCache)) {
      if (accountOwner[alt] === null) accountOwner[alt] = owner || '录制中';
    }
    // 失效账号占位，防止被分配
    for (const alt of DISABLED_ACCOUNTS) accountOwner[alt] = '账号不可用';
    const allS = [...STREAMERS, ...TEMP_STREAMERS];
    const liveList = await fetchLiveList();
    const results = await Promise.all(
      allS.map(async (s) => {
        try {
          // 高优先级主播（かも/のん）：每轮单独查一次，保证开播能被第一时间发现（不依赖全站列表）
          if (s.priority) {
            const res = await getLive(s.uid);
            s._lastSingleAt = Date.now();
            return { s, res };
          }
          const inList = liveList ? liveList.get(s.uid) : null;
          const stale = !s._lastSingleAt || Date.now() - s._lastSingleAt > 60000;
          // 60 秒内的单查结果还在有效期内：不在全站列表里就当作没在播（以前这里会误走单查，等于没降频）
          if (!stale) {
            return { s, res: inList ? { live: inList, soon: null, all: [inList] } : { live: null, soon: null } };
          }
          let res = await getLive(s.uid);
          s._lastSingleAt = Date.now();
          if ((!res || res.err) && inList) res = { live: inList, soon: null, all: [inList] };
          else if (inList && res && !res.live) res.live = inList;
          return { s, res };
        } catch (e) {
          return { s, res: { err: e.message } };
        }
      })
    );
    // 优先主播（priority:1）先处理，账号不够时它先抢到号
    results.sort((a, b) => (b.s.priority ? 1 : 0) - (a.s.priority ? 1 : 0));
    for (const { s, res } of results) {
      if (!res || res.err) continue;
      roundOk = true;
      liveMap[s.uid] = res.live || null;
      // 预约开播：3 分钟内要开播且现在还没 live → 提前派发，抢在开播前进入房间
      // （启动 + 入场大约要 40~60 秒，提前派发能把"播一半才进去"的延迟压到最小）
      if (!res.live && res.soon && !s.ignoreIds?.includes?.(res.soon.id)) {
        const key = s.uid + '|' + res.soon.id;
        if (!seen.has(key)) {
          const lead = Math.round((new Date(res.soon.scheduledStartAt || res.soon.scheduledAt).getTime() - Date.now()) / 1000);
          console.log('PREWARM', s.name, 'scheduled in', lead + 's', 'id=' + res.soon.id);
          let alt = String(s.useAlt || '0');
          let canDispatch = true;
          if (s.flexible) {
            const picked = ['3', '2', '1', '0'].find((k) => !accountOwner[k]);
            if (!picked) { console.log('ALL accounts busy, skip prewarm', s.name); canDispatch = false; }
            else alt = picked;
          }
          if (canDispatch) {
            if (await isLiveAlreadyRecording(res.soon.id)) {
              console.log('prewarm skip, already recording', s.name, res.soon.id);
              seen.add(key);
            } else {
              seen.add(key);
              s.assignedAlt = alt;
              accountOwner[alt] = s.name;
              const okp = await dispatch('record.yml', { live_id: res.soon.id, live_short: String(res.soon.id).slice(0, 8), streamer_uid: s.uid, streamer_name: s.name || '', use_alt: alt, prewarm: '1' });
              console.log('PREWARM dispatch', s.name, okp ? 'ok' : 'failed');
              if (!okp) { seen.delete(key); s.assignedAlt = undefined; accountOwner[alt] = null; }
            }
          }
        }
      }
    }
    currentLive = liveMap; // 供置顶清单显示"正在录制"

    // 统计"账号当前被谁占用"：长期主播在播算占用，临时主播已派发的任务也算占用
    // 目标是任一时刻同一个账号只服务一个直播间，避免互踢
    const orderedAll = [...STREAMERS, ...TEMP_STREAMERS].sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0));
    for (const s of orderedAll) {
      const live = liveMap[s.uid];
      const assigned = s.assignedAlt !== undefined ? String(s.assignedAlt) : null;
      // 长期主播固定占号（在播才算）
      if (!s.flexible) {
        if (!live) continue;
        const fixed = String(s.useAlt);
        if (!accountOwner[fixed]) accountOwner[fixed] = s.name;
      } else if (assigned !== null) {
        // 临时/灵活主播：已派发（含预热、还没开播）就占号，否则两个灵活主播会抢同一个号
        const dispatched = live
          ? seen.has(s.uid + '|' + live.id)
          : Array.from(seen).some((k) => k.startsWith(s.uid + '|'));
        if (dispatched && !accountOwner[assigned]) accountOwner[assigned] = s.name;
      }
    }
    console.log('account owners now: MAIN=' + (accountOwner['0'] || '-') + ' ALT=' + (accountOwner['1'] || '-') + ' ALT2=' + (accountOwner['2'] || '-') + ' ALT3=' + (accountOwner['3'] || '-'));

    for (const s of orderedAll) {
      const live = liveMap[s.uid];
      if (!live) continue;
      if (s.ignoreIds && s.ignoreIds.includes(live.id)) {
        console.log('skip ignored stream', s.name, live.id);
        continue;
      }
      const key = s.uid + '|' + live.id;
      console.log('LIVE', s.name, live.id, live.title || '');
      if (seen.has(key)) {
        if (!s.priority) continue;
        // 高优先级主播（かも/のん）：上一次派发的录制已经结束（失败/被取消）但直播还在 → 重新补录，
        // 同一场最多补 2 次，防止死循环。否则 cancelled 后 seen 命中就再也不录，整场丢掉。
        if (await isLiveAlreadyRecording(live.id)) continue;
        s._retry = s._retry || {};
        const tries = s._retry[key] || 0;
        if (tries >= 2) continue;
        s._retry[key] = tries + 1;
        console.log('PRIORITY retry', s.name, live.id, 'attempt', tries + 1);
      }
      // 这场已经在录了（watchdog 重启 / 用户重复加任务）→ 绝不再派一遍
      if (await isLiveAlreadyRecording(live.id)) {
        console.log('already recording, skip dispatch', s.name, live.id);
        seen.add(key);
        continue;
      }

      // 灵活分配：挑一个当前没被占用的账号（三个号），都忙就等
      let useAlt = String(s.useAlt || '0');
      if (s.flexible) {
        // 优先用 ALT / ALT2（主号留给 のん），再落到主号
        const order = ['3', '2', '1', '0'].filter((k) => !DISABLED_ACCOUNTS.includes(k));
        let picked = order.find((k) => !accountOwner[k]);
        // 优先主播（かも）没有空闲账号 → 停掉一条临时录制，把号腾出来
        if (!picked && s.priority) {
          console.log('PRIORITY', s.name, 'live but no free account -> preempt a temp recording');
          picked = await preemptOne(accountOwner);
        }
        if (!picked) {
          console.log('ALL accounts busy, defer', s.name, 'to next round');
          continue;
        }
        useAlt = picked;
        console.log('assign account for', s.name, '->', picked === '0' ? 'MAIN' : 'ALT' + picked, '(busy: MAIN=' + (accountOwner['0'] || '-') + ' ALT=' + (accountOwner['1'] || '-') + ' ALT2=' + (accountOwner['2'] || '-') + ' ALT3=' + (accountOwner['3'] || '-') + ')');
      }

      seen.add(key);
      s.assignedAlt = useAlt;
      accountOwner[useAlt] = s.name;
      const ok = await dispatch('record.yml', { live_id: live.id, live_short: String(live.id).slice(0, 8), streamer_uid: s.uid, streamer_name: s.name || '', use_alt: useAlt });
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
          saveConfig().catch((e) => console.log('saveConfig bg err', e.message)); // 后台写，不阻塞响应
        }
      }
    }

    if (roundOk) {
      consecutiveFail = 0;
    } else {
      consecutiveFail++;
      console.log('round failed, consecutive =', consecutiveFail);
      if (consecutiveFail >= MAX_CONSECUTIVE_FAIL) {
        // 退出会留出空窗（cron 6h 才兜底，之前 403 封了约 2h 就漏录了一场）。
        // 改成退避后继续重试：临时 403/限流过去后自动恢复监控。
        console.log('too many consecutive failures, back off 60s and keep retrying');
        lastBeat = Date.now();
        await sleep(60000);
        consecutiveFail = 0;
        continue;
      }
    }

    // 每轮都打心跳（便于排查"是不是卡住了"）
    lastBeat = Date.now();
    console.log('round', rounds, 'ok=' + roundOk, 'at', new Date().toISOString());
    if (rounds % 5 === 0 || recentUploads.length === 0) { await refreshRecentUploads(); }
    try { await keepRepoAlive(); } catch (e) { console.log('keepalive outer err', e.message); }
    try { await checkAuthHealth(TG_CHAT_ID); } catch (e) { console.log('auth health outer err', e.message); }
    // 每轮刷新置顶清单（正在录制/剩余场次要跟着变；防重发逻辑已在 renderList 里）
    try {
      await renderList();
    } catch (e) {
      console.log('periodic renderList err', e.message);
    }

    await sleep(SLEEP);
  }

  if (Date.now() - start >= MAX_RUN_MS) {
    console.log('watchdog timeout, chaining next');
    await dispatch('watchdog.yml', {});
  }
})();
