// Telegram 命令处理器：改 streamers.json，不需要开电脑
// 命令：/add <链接|uid> [场次]  /long <链接|uid>  /list  /del <名字|uid>
const fs = require('fs');
const path = require('path');

const BOT = process.env.TG_BOT_TOKEN;
const CHAT = String(process.env.TG_CHAT || '');
const PAT = process.env.GH_PAT;
const REPO = process.env.GITHUB_REPOSITORY || 'pickhaverlogan04-blip/otobanana-record';
const OFFSET_KEY = '.bot-offset';

const api = (m, body) =>
  fetch(`https://api.telegram.org/bot${BOT}/${m}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).then((r) => r.json());

async function reply(text) {
  try {
    await api('sendMessage', { chat_id: CHAT, text, parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (e) {
    console.log('reply err', e.message);
  }
}

function loadCfg() {
  const p = path.join(__dirname, 'streamers.json');
  const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  cfg.longTerm = cfg.longTerm || [];
  cfg.temp = cfg.temp || [];
  return cfg;
}

// 从各种形式的输入里提取 uid
function parseUid(text) {
  if (!text) return null;
  const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0] : null;
}

async function fetchName(uid) {
  try {
    const r = await fetch(`https://otobanana.com/api/users/${uid}/`, { headers: { Accept: 'application/json' } });
    const j = await r.json();
    return j.name || uid.slice(0, 8);
  } catch (e) {
    return uid.slice(0, 8);
  }
}

// 写回仓库里的 streamers.json
async function saveCfg(cfg, msg) {
  const content = JSON.stringify({ _comment: '主播清单配置。改这个文件即可增删录制任务。', longTerm: cfg.longTerm, temp: cfg.temp }, null, 2);
  const url = `https://api.github.com/repos/${REPO}/contents/streamers.json`;
  const headers = { Authorization: `Bearer ${PAT}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'bot-control' };
  const cur = await (await fetch(url, { headers })).json();
  const payload = { message: msg || 'chore: bot update streamers.json', content: Buffer.from(content).toString('base64') };
  if (cur && cur.sha) payload.sha = cur.sha;
  const r = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(payload) });
  return r.status;
}

// 触发看门狗重启，让新配置立刻生效
async function restartWatchdog() {
  try {
    const url = `https://api.github.com/repos/${REPO}/actions/workflows/watchdog.yml/dispatches`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PAT}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main' }),
    });
    return r.status;
  } catch (e) {
    return 0;
  }
}

function listText(cfg) {
  const lines = ['<b>长期录制</b>（每场都录）'];
  if (!cfg.longTerm.length) lines.push('  （空）');
  cfg.longTerm.forEach((s, i) => lines.push(`  ${i + 1}. ${s.name}  [账号${s.useAlt}]`));
  lines.push('', '<b>临时录制</b>（录满自动移除）');
  if (!cfg.temp.length) lines.push('  （空）');
  cfg.temp.forEach((s, i) => lines.push(`  ${i + 1}. ${s.name}  还剩 ${s.remainStreams} 场`));
  return lines.join('\n');
}

(async () => {
  if (!BOT || !PAT) {
    console.log('missing TG_BOT_TOKEN or GH_PAT');
    return;
  }

  // Actions 里本地文件不持久，改用"只看最近 5 分钟内的消息"防重复执行
  const WINDOW_SEC = 300;
  const nowSec = Math.floor(Date.now() / 1000);
  const res = await api('getUpdates', { timeout: 0, allowed_updates: ['message'] });
  if (!res.ok) {
    console.log('getUpdates failed', JSON.stringify(res).slice(0, 200));
    return;
  }
  const updates = res.result || [];
  if (!updates.length) {
    console.log('no new commands');
    return;
  }

  for (const u of updates) {
    const msg = u.message || {};
    const age = nowSec - (msg.date || 0);
    if (age > WINDOW_SEC) continue; // 太旧的命令不处理
    const text = (msg.text || '').trim();
    if (!text.startsWith('/')) continue;
    const chatId = String(msg.chat && msg.chat.id);
    if (CHAT && chatId !== CHAT) {
      console.log('ignore command from foreign chat', chatId);
      continue;
    }

    console.log('incoming:', text.slice(0, 100));
    const cfg = loadCfg();
    const parts = text.split(/\s+/);
    const cmd = (parts[0] || '').replace(/@.*$/, '').toLowerCase();
    const arg = parts[1] || '';

    // 自然语言识别：只要消息里带 otobanana 链接或 uid，就自动当添加任务处理
    const autoUid = parseUid(text);
    if (autoUid && !cmd.startsWith('/')) {
      const isLong = /长期|一直|每次都|以后都|永久|一直录/.test(text);
      const mNum = text.match(/(\d+)\s*场/);
      const n = mNum ? Math.max(1, parseInt(mNum[1], 10)) : 1;
      // 用户说"本场不录/下一场"时，跳过当前正在播的那一场
      const skipCurrent = /本场不录|这场不录|当前不录|下一场|下场|下次开播/.test(text);
      let skipIds = [];
      if (skipCurrent) {
        try {
          const lr = await fetch(`https://otobanana.com/api/livestreams?streamerId=${autoUid}`, { headers: { Accept: 'application/json' } });
          const lj = await lr.json();
          const live = (lj.items || []).find((x) => x.status === 'live');
          if (live) {
            skipIds = [live.id];
            console.log('will skip current stream', live.id);
          } else {
            console.log('skipCurrent requested but not live now');
          }
        } catch (e) {
          console.log('skip lookup err', e.message);
        }
      }
      const name = await fetchName(autoUid);
      if (isLong) {
        if (cfg.longTerm.some((s) => s.uid === autoUid)) {
          await reply(`已经在长期列表里了：${name}`);
          continue;
        }
        const entry = { uid: autoUid, name, useAlt: '0', flexible: true };
        if (skipIds.length) entry.ignoreIds = skipIds;
        cfg.longTerm.push(entry);
        const st = await saveCfg(cfg, `feat: add long-term ${name}`);
        const ws = await restartWatchdog();
        await reply(`✅ 长期录制：${name}\n以后每场都录（保存=${st} 看门狗=${ws}）`);
      } else {
        const exist = cfg.temp.find((s) => s.uid === autoUid);
        if (exist) {
          exist.remainStreams += n;
          const st = await saveCfg(cfg, `feat: topup ${name}`);
          const ws = await restartWatchdog();
          await reply(`✅ ${name} 的场次 +${n}，现在共 ${exist.remainStreams} 场（保存=${st} 看门狗=${ws}）`);
        } else {
          const te = { uid: autoUid, name, useAlt: '1', flexible: true, remainStreams: n };
          if (skipIds.length) te.ignoreIds = skipIds;
          cfg.temp.push(te);
          const st = await saveCfg(cfg, `feat: add temp ${name} x${n}`);
          const ws = await restartWatchdog();
          await reply(`✅ 临时录制：${name}，录 ${n} 场后自动移除（保存=${st} 看门狗=${ws}）`);
        }
      }
      continue;
    }

    if (cmd === '/list') {
      await reply(listText(cfg));
      continue;
    }

    if (cmd === '/add' || cmd === '/long') {
      const uid = parseUid(arg);
      if (!uid) {
        await reply('用法：\n/add &lt;主播链接或uid&gt; [场次]\n/long &lt;主播链接或uid&gt;');
        continue;
      }
      const name = await fetchName(uid);
      if (cmd === '/long') {
        if (cfg.longTerm.some((s) => s.uid === uid)) {
          await reply(`已经在长期列表里了：${name}`);
          continue;
        }
        cfg.longTerm.push({ uid, name, useAlt: '0', flexible: true });
        const st = await saveCfg(cfg, `feat: add long-term ${name}`);
        const ws = await restartWatchdog();
        await reply(`✅ 已加入<b>长期录制</b>：${name}\n（保存=${st} 重启看门狗=${ws}）`);
      } else {
        const n = Math.max(1, parseInt(parts[2], 10) || 1);
        const exist = cfg.temp.find((s) => s.uid === uid);
        if (exist) {
          exist.remainStreams += n;
          await reply(`已在临时列表里，${name} 的剩余场次 +${n} → 共 ${exist.remainStreams} 场`);
        } else {
          cfg.temp.push({ uid, name, useAlt: '1', flexible: true, remainStreams: n });
          await reply(`✅ 已加入<b>临时录制</b>：${name}，录 ${n} 场后自动移除`);
        }
        const st = await saveCfg(cfg, `feat: add temp ${name} x${n}`);
        const ws = await restartWatchdog();
        await reply(`（保存=${st} 重启看门狗=${ws}）`);
      }
      continue;
    }

    if (cmd === '/del') {
      const target = (arg || '').toLowerCase();
      if (!target) {
        await reply('用法：/del &lt;主播名或uid&gt;');
        continue;
      }
      const uid = parseUid(target);
      const before = cfg.longTerm.length + cfg.temp.length;
      cfg.longTerm = cfg.longTerm.filter((s) => (uid ? s.uid !== uid : String(s.name).toLowerCase() !== target));
      cfg.temp = cfg.temp.filter((s) => (uid ? s.uid !== uid : String(s.name).toLowerCase() !== target));
      const after = cfg.longTerm.length + cfg.temp.length;
      if (before === after) {
        await reply(`没找到：${arg}`);
        continue;
      }
      const st = await saveCfg(cfg, `chore: remove ${arg}`);
      const ws = await restartWatchdog();
      await reply(`🗑 已删除 ${arg}（保存=${st} 重启看门狗=${ws}）`);
      continue;
    }

    await reply('可用命令：\n/add &lt;链接|uid&gt; [场次]\n/long &lt;链接|uid&gt;\n/list\n/del &lt;名字|uid&gt;');
  }

  console.log('done processing', updates.length, 'updates');
})();
