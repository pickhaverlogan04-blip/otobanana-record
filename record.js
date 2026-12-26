const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

let LIVE_ID = process.env.LIVE_ID;
const OUT = process.env.OUT_DIR || 'out';
const TITLE = process.env.TITLE || '';
const STREAMER = process.env.STREAMER_UID || 'a28c1be1-bb11-43fc-935a-c6c85bbb40e7';
const API = 'https://otobanana.com/api/livestreams?streamerId=' + STREAMER;

if (!LIVE_ID) {
  console.log('no LIVE_ID, exit');
  process.exit(0);
}

let cookies = [];
try {
  cookies = JSON.parse((process.env.OTO_COOKIES || '[]').replace(/^\uFEFF/, ''));
} catch (e) {
  console.log('cookie parse error', e.message);
}
console.log('cookies loaded:', cookies.length);

// ===== 登录态完整性自检（必须在录制前，不能等到录完静音才发现）=====
// 缺 refresh_token 意味着 access_token 一过期就再也续不上，会一路录到登录页。
(function assertCookiesComplete() {
  const names = cookies.map((c) => c && c.name).filter(Boolean);
  const need = ['device_id', 'access_token', 'refresh_token'];
  const missing = need.filter((n) => !names.includes(n));
  if (missing.length) {
    const msg = `COOKIE INCOMPLETE: 缺 ${missing.join(', ')}（当前 ${names.length} 条: ${names.join(',')}）`;
    console.log('::error::' + msg);
    console.log(msg);
    // 尽量告警到群里（失败也继续报错退出）
    const tok = process.env.TG_BOT_TOKEN;
    const chat = process.env.TG_CHAT;
    if (tok && chat) {
      const which = ({ '0': '主账号', '1': 'ALT', '2': 'ALT2', '3': 'ALT3' })[process.env.USING_ALT || '0'] || ('ALT' + (process.env.USING_ALT || ''));
      const body = JSON.stringify({
        chat_id: chat,
        text: `⚠️ 登录态不完整，本次录制已中止\n账号：${which}\n缺失：${missing.join('、')}\n请重新登录这个账号。`,
      });
      fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15000),
      }).catch(() => {});
    }
    process.exit(1);
  }
  console.log('cookie completeness OK (has device_id/access_token/refresh_token)');
})();

// 服务端登录态失效（refresh_token 被轮换/被踢下线）时页面会跳 /login。
// 以前这里会一直对着登录页录到直播结束，产出几十分钟空白静音才失败；
// 现在一律立刻中止 + 群里告警，宁可没有文件也不要无声文件。
function alertAndAbort(reason) {
  const which = ({ '0': '主账号', '1': 'ALT', '2': 'ALT2', '3': 'ALT3' })[process.env.USING_ALT || '0'] || ('ALT' + (process.env.USING_ALT || ''));
  console.log('::error::ACCOUNT LOGGED OUT (' + which + '): ' + reason);
  const tok = process.env.TG_BOT_TOKEN;
  const chat = process.env.TG_CHAT || process.env.TG_CHAT_ID;
  if (tok && chat) {
    try {
      fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chat,
          text: `⚠️ 账号 ${which} 登录态失效，本次录制已中止\n原因：${reason}\n请重新登录这个账号，否则下一场还会失败。`,
        }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => {});
    } catch (e) {}
  }
  process.exit(1);
}


// 只看"主播是否在播"，并返回当前场次 id（主播中途重开直播间时 id 会变）
async function checkLive() {
  try {
    const r = await fetch(API, { headers: { Accept: 'application/json' } });
    const j = await r.json();
    const live = (j.items || []).find((x) => x.status === 'live');
    return { live: !!live, id: live ? live.id : null };
  } catch (e) {
    return { live: null, id: null };
  }
}

async function stillLive() {
  try {
    const r = await fetch(API, { headers: { Accept: 'application/json' } });
    const j = await r.json();
    const live = (j.items || []).find((x) => x.status === 'live' && x.id === LIVE_ID);
    return !!live;
  } catch (e) {
    console.log('api check err', e.message);
    return true;
  }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const HEADLESS = process.env.HEADLESS !== '0';
  console.log('headless=' + HEADLESS);
  const browser = await chromium.launch({
    headless: HEADLESS,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled',
      '--use-fake-ui-for-media-stream',
    ],
  });
  // 记下浏览器创建时刻：Playwright 的 recordVideo 从这里就开始录了，
  // 而音频要等入场后才开始，两者时差必须记录下来，合成时裁掉视频头部
  const videoStartedAt = Date.now();
  let enterAtLocal = 0; // Node 侧记录的入场时间（页面 __recState.enterAtMs 不可靠）
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 720, height: 1280 },
    locale: 'ja-JP',
    recordVideo: { dir: path.join(OUT, 'video'), size: { width: 720, height: 1280 } },
  });

  // access_token 只有 15 分钟，录制前先用 refresh_token 换新的
  // 解析 JWT 的 exp，判断 access_token 是否还有效（有效期 900 秒）
  function accessTokenExpMs() {
    try {
      const at = cookies.find((c) => c.name === 'access_token');
      if (!at || !at.value) return 0;
      const parts = String(at.value).split('.');
      if (parts.length < 2) return 0;
      const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      return (Number(payload.exp) || 0) * 1000;
    } catch (e) {
      return 0;
    }
  }

  async function refreshTokens() {
    const rt = cookies.find((c) => c.name === 'refresh_token');
    const dev = cookies.find((c) => c.name === 'device_id');
    if (!rt || !rt.value) {
      console.log('no refresh_token, skip refresh');
      return;
    }
    // 关键：refresh_token 是一次性的，能不刷就不刷。
    // access_token 还有 ≥3 分钟有效期时直接用（页面加载会自己续期，我们再刷只会互相消耗）
    const expMs = accessTokenExpMs();
    const leftSec = expMs ? Math.round((expMs - Date.now()) / 1000) : null;
    if (leftSec !== null && leftSec > 180) {
      console.log('access_token still valid for ' + leftSec + 's, skip refresh (save one-time token)');
      return;
    }
    console.log('access_token exp in ' + (leftSec === null ? 'unknown' : leftSec + 's'), '- refreshing');
    try {
      const r = await fetch('https://otobanana.com/api/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `refresh_token=${rt.value}; device_id=${dev ? dev.value : ''}`,
        },
        body: JSON.stringify({ refreshToken: rt.value }),
      });
      if (!r.ok) {
        const txt = await r.text().catch(() => '');
        console.log('refresh failed', r.status, txt.slice(0, 120));
        // 401/403 = refresh_token 已失效，这个账号必须重新登录；宁可中止也不要录到登录页
        if (r.status === 401 || r.status === 403) {
          const tok = process.env.TG_BOT_TOKEN;
          const chat = process.env.TG_CHAT;
          if (tok && chat) {
            const which = ({ '0': '主账号', '1': 'ALT', '2': 'ALT2', '3': 'ALT3' })[process.env.USING_ALT || '0'] || ('ALT' + (process.env.USING_ALT || ''));
            fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: chat,
                text: `⚠️ 账号 ${which} 的 refresh_token 已失效（HTTP ${r.status}）\n本次录制已中止，请重新登录这个账号。`,
              }),
              signal: AbortSignal.timeout(15000),
            }).catch(() => {});
          }
          throw new Error('REFRESH_TOKEN_INVALID');
        }
        return;
      }
      const setCookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
      let changed = 0;
      for (const line of setCookies) {
        const first = line.split(';')[0];
        const i = first.indexOf('=');
        if (i < 0) continue;
        const nm = first.slice(0, i).trim();
        const val = first.slice(i + 1).trim();
        const ex = cookies.find((c) => c.name === nm);
        if (ex) {
          ex.value = val;
        } else {
          cookies.push({ name: nm, value: val, domain: 'otobanana.com', path: '/', httpOnly: true, secure: true });
        }
        changed++;
      }
      console.log('tokens refreshed:', changed, 'cookies updated');
      if (changed > 0) {
        const ok = await persistCookies();
        if (!ok) {
          // GH_PAT 失效等原因写不回 Secret：继续录（当场视频要保住），但要大声告警。
          // 下一场可能因 Secret 里是旧 refresh_token 而需要重新登录。
          console.log('::warning::SECRET_PERSIST_FAILED (GH_PAT invalid?) - continue recording anyway');
        }
      }
    } catch (e) {
      // refresh_token 失效必须冒泡出去中止录制（不能用坏 token 一路录到登录页）
      const m = String(e.message || '');
      if (/REFRESH_TOKEN_INVALID/.test(m)) throw e;
      console.log('refresh err', e.message);
    }
  }

  // refresh_token 是一次性的，刷新后必须写回 Secret，否则下一场无法续期
  async function persistCookies() {
    const pat = process.env.GH_PAT;
    const repo = process.env.GITHUB_REPOSITORY;
    if (!pat || !repo) {
      console.log('no GH_PAT/GITHUB_REPOSITORY, skip secret persist');
      return false;
    }
    // 写回失败会让 token 链断掉（下次用已消耗的 refresh_token → 401），
    // 所以这里必须重试，最终失败要大声告警而不是静默继续
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const sodium = require('libsodium-wrappers');
        await sodium.ready;
        const pkRes = await fetch(`https://api.github.com/repos/${repo}/actions/secrets/public-key`, {
          headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json' },
        });
        if (!pkRes.ok) {
          console.log(`get public key failed (attempt ${attempt}):`, pkRes.status);
          await new Promise((r) => setTimeout(r, 2000 * attempt));
          continue;
        }
        const pk = await pkRes.json();
        const value = JSON.stringify(
          cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || '/' }))
        );
        const sealed = sodium.crypto_box_seal(sodium.from_string(value), sodium.from_base64(pk.key, sodium.base64_variants.ORIGINAL));
        const b64 = sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
        const ua = process.env.USING_ALT || '0';
        const target = ua === '3' ? 'OTO_COOKIES_ALT3' : ua === '2' ? 'OTO_COOKIES_ALT2' : ua === '1' ? 'OTO_COOKIES_ALT' : 'OTO_COOKIES';
        const put = await fetch(`https://api.github.com/repos/${repo}/actions/secrets/${target}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${pat}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ encrypted_value: b64, key_id: pk.key_id }),
        });
        console.log('secret persisted:', target, put.status, `(attempt ${attempt})`);
        if (put.ok) return true;
        const errTxt = await put.text().catch(() => '');
        console.log('secret persist failed body:', errTxt.slice(0, 160));
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      } catch (e) {
        console.log(`persist err (attempt ${attempt}):`, e.message);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    // 三次都失败：必须让人知道，否则下次录制必 401
    console.log('::error::SECRET PERSIST FAILED 3x - token chain may break!');
    const tg = process.env.TG_BOT_TOKEN;
    const chat = process.env.TG_CHAT || process.env.TG_CHAT_ID;
    if (tg && chat) {
      try {
        await fetch(`https://api.telegram.org/bot${tg}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chat, text: '⚠️ 登录态写回失败（3次）！下次录制可能会掉登录，请尽快重新登录账号。' }),
        });
      } catch (e) {}
    }
    return false;
  }
  await refreshTokens();

  const normalized = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : -1,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    sameSite: c.sameSite === 'Strict' ? 'Strict' : c.sameSite === 'None' ? 'None' : 'Lax',
  }));
  try {
    await ctx.addCookies(normalized);
  } catch (e) {
    console.log('addCookies error', e.message);
  }

  const page = await ctx.newPage();
  let count = 0;
  await page.exposeFunction('__deliverChunk', (b64, idx) => {
    try {
      const buf = Buffer.from(b64, 'base64');
      const name = `part_${String(idx).padStart(4, '0')}.webm`;
      fs.writeFileSync(path.join(OUT, name), buf);
      count++;
      console.log(`chunk ${idx} saved ${buf.length} bytes`);
    } catch (e) {
      console.log('save chunk error', e.message);
    }
  });

  await page.addInitScript({ path: 'recorder.js' });

  const url = `https://otobanana.com/livestreams/${LIVE_ID}`;
  console.log('goto', url);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto err', e.message));

  // 一进来就是登录页 = cookie 在服务端已失效，别浪费时间等下按钮
  if (/\/login|type=login/.test(page.url())) {
    await page.waitForTimeout(4000); // 给前端自动续期一次机会
    if (/\/login|type=login/.test(page.url())) {
      alertAndAbort('打开直播间被重定向到登录页 ' + page.url());
    } else {
      console.log('login redirect self-healed after refresh, url=' + page.url());
    }
  }

  // 入场：注入脚本 autoEnter 会在页面内反复轮询点击「確認して配信に参加する！」。
  // 这里只做确认等待（waitForFunction 在页面内轮询，不依赖 CDP 往返），并保留一次兜底点击。
  page.on('crash', () => console.log('PAGE CRASHED'));
  try {
    // 预热的任务（开播前就派发）要多等一会儿：此时页面还没有入场按钮，按钮出现后 autoEnter 会自动点
    const ENTER_TIMEOUT = String(process.env.PREWARM || '') === '1' ? 240000 : 90000;
    const enterOk = await page
      .waitForFunction(() => window.__recState && window.__recState.entered === true, { timeout: ENTER_TIMEOUT })
      .then(() => true)
      .catch(() => false);
    console.log('ENTER confirmed:', enterOk);
    // 入场成功后由 Node 侧自己记时间戳（页面里的 __recState.enterAtMs 有时拿不到）
    enterAtLocal = Date.now();

    if (!enterOk) {
      const clickRes = await Promise.race([
        page.evaluate(() => {
          try {
            const btns = Array.from(document.querySelectorAll('button'));
            const b = btns.find((x) => /確認して配信に参加する|配信に参加する|参加する|入室/.test((x.innerText || '')));
            if (b) { b.click(); return 'clicked:' + (b.innerText || '').trim().slice(0, 24); }
            return 'no-button(' + btns.length + ')';
          } catch (e) { return 'ERR:' + e.message; }
        }),
        new Promise((r) => setTimeout(() => r('evaluate-timeout'), 8000)),
      ]);
      console.log('ENTER fallback:', clickRes);
    }

    const st = await Promise.race([
      page.evaluate(() => ({
        rec: window.__recState || null,
        media: document.querySelectorAll('audio,video').length,
      })),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 8000)),
    ]);
    console.log('ENTER state:', JSON.stringify(st));
    // 入场失败且停在登录页：账号被踢/令牌失效，空录下去没有意义
    if (!enterOk && /\/login|type=login/.test(page.url())) {
      alertAndAbort('入场失败，页面停在登录页 ' + page.url());
    }
  } catch (e) {
    console.log('enter err', e.message);
  }
  const MAX_SEC = Number(process.env.MAX_SEC || 0);
  if (MAX_SEC > 0) console.log('max duration: ' + MAX_SEC + 's');
  const started = Date.now();
  let lastLog = 0;
  let volChecks = 0;
  let lastLiveConfirmedAt = Date.now();
  let silentStreak = 0;
  let evalFails = 0; // evaluate 连续失败计数（页面无响应时退出）
  const REOPEN_TOLERANCE_MS = 5 * 60 * 1000; // 5 分钟内换 id 视为"重开"，超过视为"新的一场"
  function tryMeasureOne(file) {
    try {
      if (!fs.existsSync(file)) return null;
      if (fs.statSync(file).size < 1024) return null; // 空/半截分片直接跳过
      const r = require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
      const txt = String((r.stderr || '') + (r.stdout || ''));
      const m = txt.match(/mean_volume:\s*(-?[\d.]+) dB/);
      return m ? parseFloat(m[1]) : null;
    } catch (e) { return null; }
  }
  function measureVolume() {
    // 旧实现直接测"倒数第二个分片"：WebM 只有第一片带 header，后续分片单独喂给
    // ffmpeg 解析不出音频 → 永远回退到 parts[0]，于是 VOLUME_CHECK 每 90 秒都报
    // 同一个开头音量（实测连续 19 次 -44.1dB），音频中途死掉完全发现不了。
    // 现在把「第一片(带 header) + 最近 8 片」拼成临时文件再测，才是真正的当前音量。
    let parts = [];
    try {
      parts = fs.readdirSync(OUT).filter((f) => /^part_\d+\.webm$/.test(f)).sort();
    } catch (e) { return { mv: null, frozen: false }; }
    if (!parts.length) return { mv: null, frozen: false };

    // 冻结检测：CBR 编码下静音分片大小相同但内容不同；连续 3 片字节完全相同 = 数据卡死
    let frozen = false;
    if (parts.length >= 3) {
      try {
        const crypto = require('crypto');
        const h = parts.slice(-3).map((p) => crypto.createHash('md5').update(fs.readFileSync(path.join(OUT, p))).digest('hex'));
        frozen = h[0] === h[1] && h[1] === h[2];
      } catch (e) {}
    }

    const tail = parts.length > 8 ? [parts[0]].concat(parts.slice(-8)) : parts;
    const probe = path.join(require('os').tmpdir(), 'oto_probe.webm');
    try {
      const fd = fs.openSync(probe, 'w');
      for (const p of tail) fs.writeSync(fd, fs.readFileSync(path.join(OUT, p)));
      fs.closeSync(fd);
    } catch (e) { return { mv: null, frozen }; }

    const run = (args) => {
      const r = require('child_process').spawnSync(
        'ffmpeg',
        ['-hide_banner'].concat(args).concat(['-af', 'volumedetect', '-f', 'null', '-']),
        { encoding: 'utf8', timeout: 90000 }
      );
      const txt = String((r.stderr || '') + (r.stdout || ''));
      const m = txt.match(/mean_volume:\s*(-?[\d.]+) dB/);
      return m ? parseFloat(m[1]) : null;
    };
    let mv = run(['-sseof', '-20', '-i', probe]);
    if (mv === null) mv = run(['-i', probe]);
    return { mv, frozen };
  }
  let reloginCount = 0;
  let loginFailStreak = 0; // 连续 reload 后仍停在 /login 的次数，超过 3 次直接中止
  async function ensureInRoom() {
    // 被别的设备挤下线时页面会跳到 /login，重载并重新进房
    try {
      const u = page.url();
      const loggedOut = /\/login|type=login/.test(u);
      const hasEnter = await page.evaluate(() => {
        try {
          return !!(window.__recState && window.__recState.entered);
        } catch (e) {
          return false;
        }
      });
      if (loggedOut || !hasEnter) {
        reloginCount++;
        console.log('DETECTED logged out or left room, attempt', reloginCount, 'url=' + u);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('reload err', e.message));
        await page.waitForTimeout(6000);
        const r = await page
          .evaluate(() => {
            try {
              const btns = Array.from(document.querySelectorAll('button'));
              const b = btns.find((x) => /確認して配信に参加する|配信に参加する|参加する|入室/.test(x.innerText || ''));
              if (b) {
                b.click();
                return 'clicked';
              }
              return 'no-button';
            } catch (e) {
              return 'err:' + e.message;
            }
          })
          .catch(() => 'eval-fail');
        console.log('relogin result:', r);
        await page.waitForTimeout(5000);
        if (/\/login|type=login/.test(page.url())) {
          loginFailStreak++;
          console.log('still on login page after reload, streak =', loginFailStreak);
          if (loginFailStreak >= 3) {
            alertAndAbort('连续 3 次重载仍在登录页，cookie 已失效 url=' + page.url());
          }
        } else {
          loginFailStreak = 0;
        }
      }
    } catch (e) {
      console.log('ensureInRoom err', e.message);
    }
  }

  while (true) {
    await page.waitForTimeout(15000);
    if (Date.now() - started > 30000 && (Date.now() - started) % 60000 < 16000) {
      await ensureInRoom();
    }
    let st = null;
    try {
      // evaluate 必须带超时：页面一旦无响应，这个调用会永久挂起整个录制循环
      st = await Promise.race([
        page.evaluate(() => window.__recState || null),
        new Promise((_, rej) => setTimeout(() => rej(new Error('evaluate timeout')), 15000)),
      ]);
    } catch (e) {
      evalFails++;
      console.log('eval err', e.message, 'fails=' + evalFails);
      if (evalFails >= 6) {
        console.log('page unresponsive for', evalFails, 'rounds, stop recording to avoid hanging forever');
        break;
      }
    }
    // 全程持续自检（原来只查 3 次，超过 4.5 分钟后音频断了就再也发现不了）
    if (Date.now() - started > (volChecks + 1) * 90000) {
      volChecks++;
      const pr = measureVolume();
      const mv = pr.mv;
      console.log(`VOLUME_CHECK #${volChecks} mean_volume=${mv} dB frozen=${pr.frozen} (silent if ~-91)`);
      // null = 读分片失败（不是静音！），绝不能据此重启录音器，否则越修越断
      // frozen = 连续 3 个分片字节完全相同，音频数据已卡死（这种时候音量可能是假的有声）
      const dead = pr.frozen || (mv !== null && mv < -80);
      if (dead) {
        silentStreak++;
        console.log('AUDIO SILENT/STUCK, streak =', silentStreak, 'frozen=' + pr.frozen);
        if (silentStreak >= 2 || pr.frozen) {
          // 连续两次静音（约 3 分钟）：说明音轨已死（主播断流重连导致旧 track 失效），
          // 原地重建录音器没用，必须重新加载页面重新入场，让 WebRTC 重新建立
          console.log('PERSISTENT SILENCE -> reload page and re-enter to re-establish stream');
          try {
            const curUrl = page.url();
            await page.goto(curUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForTimeout(6000);
            await page
              .evaluate(() => {
                try {
                  const btns = Array.from(document.querySelectorAll('button'));
                  const b = btns.find((x) => /確認して配信に参加する|配信に参加する|参加する|入室/.test(x.innerText || ''));
                  if (b) { b.click(); return 'clicked'; }
                  return 'no-button';
                } catch (e) { return 'err'; }
              })
              .catch(() => 'eval-fail');
            console.log('reloaded and re-entered, waiting for audio to resume');
            silentStreak = 0;
          } catch (e) {
            console.log('reload err', e.message);
          }
        } else {
          // 第一次静音：先试原地修复（有时只是 AudioContext 被挂起）
          console.log('first silent -> soft repair');
          try {
            const rep = await page.evaluate(() => (window.__repairAudio ? window.__repairAudio() : 'no-repair-hook'));
            console.log('REPAIR result:', rep);
          } catch (e) { console.log('repair err', e.message); }
        }
      } else if (mv !== null) {
        silentStreak = 0; // 有声音，清零
      }
    }if (st && Date.now() - lastLog > 60000) {
      console.log('state', JSON.stringify(st));
      lastLog = Date.now();
    }
    if (MAX_SEC > 0 && Date.now() - started > MAX_SEC * 1000) {
      console.log('max duration reached');
      break;
    }
    if (Date.now() - started > 5.5 * 3600 * 1000) {
      console.log('time guard');
      break;
    }
    if (evalFails === 0 && Date.now() - started > 60000 && !(await stillLive())) {
      // 可能是被别的设备踢下线导致判定失败，先尝试恢复再判定
      console.log('stillLive=false, checking streamer-level status');
      const st2 = await checkLive();
      if (st2.live === true) {
        if (st2.id && st2.id !== LIVE_ID) {
          // 区分"主播重开直播间（同一场延续）"和"下一场直播"：按间隔时间判断
          const gapMs = Date.now() - lastLiveConfirmedAt;
          const gapSec = Math.round(gapMs / 1000);
          if (gapMs > REOPEN_TOLERANCE_MS) {
            console.log('stream id changed but gap=' + gapSec + 's > tolerance, treat as NEW stream -> stop');
            break;
          }
          console.log('stream RE-OPENED within ' + gapSec + 's, following:', st2.id, '(was', LIVE_ID + ')');
          LIVE_ID = st2.id;
          await page.goto('https://otobanana.com/livestreams/' + st2.id, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('follow goto err', e.message));
          await page.waitForTimeout(6000);
          await page
            .evaluate(() => {
              try {
                const btns = Array.from(document.querySelectorAll('button'));
                const b = btns.find((x) => /確認して配信に参加する|配信に参加する|参加する|入室/.test(x.innerText || ''));
                if (b) { b.click(); return 'clicked'; }
                return 'no-button';
              } catch (e) { return 'err'; }
            })
            .catch(() => 'eval-fail');
          lastLiveConfirmedAt = Date.now();
          console.log('followed reopened stream, continue recording');
          continue;
        }
        lastLiveConfirmedAt = Date.now();
        console.log('streamer still live (same id), keep recording');
      } else if (st2.live === null) {
        console.log('status unknown (network), keep recording');
      } else {
        await ensureInRoom();
        await page.waitForTimeout(5000);
        const again = await stillLive();
        if (again) {
          lastLiveConfirmedAt = Date.now();
          console.log('recovered after relogin, keep recording');
        } else {
          console.log('stream ended (confirmed: streamer offline)');
          break;
        }
      }
    }
  }

  try {
    await page.evaluate(() => window.__stopRec && window.__stopRec());
  } catch (e) {}
  await page.waitForTimeout(8000);

  // 录制结束：把浏览器里的最新 cookie 同步回 Secret
  // 页面加载时前端自己会调 refresh 续期，那份新 token 只有浏览器里才有，
  // 不读回来的话下一次用的还是旧 refresh_token → 必 401
  try {
    const fresh = await ctx.cookies();
    if (Array.isArray(fresh) && fresh.length) {
      const before = JSON.stringify(cookies.map((c) => ({ n: c.name, v: c.value })));
      cookies = fresh.filter((c) => String(c.domain || '').includes('otobanana'));
      const after = JSON.stringify(cookies.map((c) => ({ n: c.name, v: c.value })));
      if (before !== after) {
        console.log('cookies changed during session, syncing back to Secret');
        await persistCookies();
      } else {
        console.log('cookies unchanged, no need to write back');
      }
    }
  } catch (e) {
    console.log('cookie sync err', e.message);
  }

  try {
    const v = page.video();
    await page.close();
    await ctx.close();
    if (v) {
      const videoPath = await v.path();
      console.log('video path', videoPath);
      if (videoPath && fs.existsSync(videoPath)) {
        fs.copyFileSync(videoPath, path.join(OUT, 'screen.webm'));
        console.log('screen.webm copied', fs.statSync(path.join(OUT, 'screen.webm')).size);
      }
    }
  } catch (e) {
    console.log('video save err', e.message);
  }
  // 记录"录屏开头空白段有多长"：优先用入场时刻（画面真正出现的点），
  // 音频开始时刻会晚几秒，用它裁会多裁掉一点直播间画面
  try {
    let audioStartedAt = 0;
    let enterAtMs = 0;
    try {
      const s2 = await page.evaluate(() => ({
        startedAt: (window.__recState && window.__recState.startedAt) || 0,
        enterAtMs: (window.__recState && window.__recState.enterAtMs) || 0,
      }));
      audioStartedAt = Number(s2.startedAt) || 0;
      enterAtMs = Number(s2.enterAtMs) || 0;
    } catch (e) {}
    // 裁剪起点优先级：页面来的 enterAtMs → Node 侧记录的 enterAtLocal → 音频开始时刻
    const pivot = enterAtMs > 0 ? enterAtMs : (enterAtLocal > 0 ? enterAtLocal : audioStartedAt);
    const RENDER_BUFFER_MS = 3000; // 入场后弹窗消失+画面渲染的缓冲
    const offsetMs = pivot > 0 ? Math.max(0, pivot - videoStartedAt + RENDER_BUFFER_MS) : 0;
    fs.writeFileSync(path.join(OUT, 'audio_offset.txt'), String(offsetMs), 'utf8');
    console.log('blank head ms =', offsetMs, '(videoStartedAt=' + videoStartedAt + ', enterAtMs=' + enterAtMs + ', audioStartedAt=' + audioStartedAt + ')');
  } catch (e) {
    console.log('offset write err', e.message);
  }
  await browser.close();
  console.log('done, chunks =', count);
})();
