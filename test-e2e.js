const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const MP3 = 'https://media.otobanana.com/converted/users/a283e196-f4f8-4811-962b-a265c4ba6872/casts/89905f11-68cf-42cf-a529-83ca09760b88.mp3';
const OUT = 'out';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    headless: false,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    recordVideo: { dir: path.join(OUT, 'video'), size: { width: 1280, height: 900 } },
  });
  const page = await ctx.newPage();

  let chunks = 0;
  await page.exposeFunction('__deliverChunk', (b64, idx) => {
    const buf = Buffer.from(b64, 'base64');
    fs.writeFileSync(path.join(OUT, `part_${String(idx).padStart(4, '0')}.webm`), buf);
    chunks++;
    console.log(`chunk ${idx} ${buf.length} bytes`);
  });

  await page.addInitScript({ path: 'recorder.js' });
  await page.goto('about:blank');

  const r = await page.evaluate(async () => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ac = new AC();
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.value = 440;
      gain.gain.value = 0.35;
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start();
      await ac.resume();
      window.__testOsc = osc;
      return 'oscillating 440Hz state=' + ac.state;
    } catch (e) { return 'err:' + e.message; }
  });
  console.log('setup:', r);

  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(10000);
    const st = await page.evaluate(() => window.__recState || null);
    console.log('state', JSON.stringify(st));
  }

  await page.evaluate(() => window.__stopRec && window.__stopRec());
  await page.waitForTimeout(3000);

  try {
    const v = page.video();
    await page.close();
    await ctx.close();
    if (v) {
      const p = await v.path();
      if (p && fs.existsSync(p)) {
        fs.copyFileSync(p, path.join(OUT, 'screen.webm'));
        console.log('screen.webm copied', fs.statSync(path.join(OUT, 'screen.webm')).size);
      }
    }
  } catch (e) { console.log('video err', e.message); }
  await browser.close();
  console.log('RESULT chunks=' + chunks);
})();
