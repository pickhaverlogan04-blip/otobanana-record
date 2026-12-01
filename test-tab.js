const { chromium } = require('playwright');
const fs = require('fs');

const LIVE = process.env.TEST_LIVE_ID || '68684b66-8af7-4c58-bdd7-43a5cf6a8c0f';
const OUT = 'out';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    headless: false,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--enable-usermedia-screen-capturing',
      '--allow-http-screen-capture',
      '--use-fake-ui-for-media-stream',
      '--auto-accept-camera-and-microphone-capture',
    ],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();

  let chunks = 0;
  let bytes = 0;
  await page.exposeFunction('__deliverChunk', (b64, idx) => {
    const buf = Buffer.from(b64, 'base64');
    fs.writeFileSync(`${OUT}/part_${String(idx).padStart(4, '0')}.webm`, buf);
    chunks++;
    bytes += buf.length;
    console.log(`chunk ${idx} ${buf.length} bytes`);
  });

  const url = `https://otobanana.com/livestreams/${LIVE}`;
  console.log('goto', url);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto err', e.message));
  await page.waitForTimeout(8000);

  const r = await page.evaluate(async () => {
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const at = s.getAudioTracks();
      const vt = s.getVideoTracks();
      window.__cap = s;
      if (at.length === 0) return 'stream has NO audio track';

      const rec = new MediaRecorder(new MediaStream(at), { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 192000 });
      let i = 0;
      rec.ondataavailable = async (ev) => {
        if (!ev.data || ev.data.size === 0) return;
        const buf = await ev.data.arrayBuffer();
        const b64 = btoa(String.fromCharCode.apply(null, new Uint8Array(buf)));
        i++;
        window.__deliverChunk(b64, i);
      };
      rec.start(20000);
      window.__rec = rec;
      return `capture ok: audio=${at.length} video=${vt.length} tracks, recorder started`;
    } catch (e) {
      return 'err:' + e.name + ':' + e.message;
    }
  });
  console.log('capture:', r);

  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(10000);
    const st = await page.evaluate(() => ({
      recState: window.__rec ? window.__rec.state : null,
      audio: window.__cap ? window.__cap.getAudioTracks().map((t) => t.readyState + '/muted=' + t.muted) : null,
    }));
    console.log('state', JSON.stringify(st));
  }

  await page.evaluate(() => { try { window.__rec && window.__rec.stop(); } catch (e) {} });
  await page.waitForTimeout(4000);
  await browser.close();
  console.log('RESULT chunks=' + chunks + ' bytes=' + bytes);
})();
