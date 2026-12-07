const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const LIVE_ID = process.env.LIVE_ID;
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
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 720, height: 1280 },
    locale: 'ja-JP',
    recordVideo: { dir: path.join(OUT, 'video'), size: { width: 720, height: 1280 } },
  });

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

  // 入场：注入脚本 autoEnter 会在页面内反复轮询点击「確認して配信に参加する！」。
  // 这里只做确认等待（waitForFunction 在页面内轮询，不依赖 CDP 往返），并保留一次兜底点击。
  page.on('crash', () => console.log('PAGE CRASHED'));
  try {
    const enterOk = await page
      .waitForFunction(() => window.__recState && window.__recState.entered === true, { timeout: 90000 })
      .then(() => true)
      .catch(() => false);
    console.log('ENTER confirmed:', enterOk);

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
  } catch (e) {
    console.log('enter err', e.message);
  }
  const started = Date.now();
  let lastLog = 0;
  let volChecks = 0;
  function measureVolume() {
    const part = path.join(OUT, 'part_0001.webm');
    if (!fs.existsSync(part)) return null;
    try {
      const r = require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-i', part, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
      const txt = String((r.stderr || '') + (r.stdout || ''));
      const m = txt.match(/mean_volume:\s*(-?[\d.]+) dB/);
      return m ? parseFloat(m[1]) : null;
    } catch (e) { return null; }
  }
  let reloginCount = 0;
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
      st = await page.evaluate(() => window.__recState || null);
    } catch (e) {
      console.log('eval err', e.message);
    }
    if (volChecks < 3 && Date.now() - started > (volChecks + 1) * 90000) {
      volChecks++;
      const mv = measureVolume();
      console.log(`VOLUME_CHECK #${volChecks} mean_volume=${mv} dB (silent if ~-91)`);
      if (mv === null || mv < -80) {
        console.log('AUDIO SILENT -> triggering repair');
        try {
          const rep = await page.evaluate(() => (window.__repairAudio ? window.__repairAudio() : 'no-repair-hook'));
          console.log('REPAIR result:', rep);
        } catch (e) { console.log('repair err', e.message); }
      }
    }if (st && Date.now() - lastLog > 60000) {
      console.log('state', JSON.stringify(st));
      lastLog = Date.now();
    }
    if (Date.now() - started > 5.5 * 3600 * 1000) {
      console.log('time guard');
      break;
    }
    if (Date.now() - started > 60000 && !(await stillLive())) {
      // 可能是被别的设备踢下线导致判定失败，先尝试恢复再判定
      console.log('stillLive=false, try relogin before ending');
      await ensureInRoom();
      await page.waitForTimeout(5000);
      const again = await stillLive();
      if (again) {
        console.log('recovered after relogin, keep recording');
      } else {
        console.log('stream ended (confirmed after relogin)');
        break;
      }
    }
  }

  try {
    await page.evaluate(() => window.__stopRec && window.__stopRec());
  } catch (e) {}
  await page.waitForTimeout(8000);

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
  await browser.close();
  console.log('done, chunks =', count);
})();