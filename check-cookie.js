// 检查两个 OTOBANANA 账号的 cookie 是否仍有效
const TOKEN = process.env.TG_BOT_TOKEN;
const CHAT = process.env.TG_CHAT;

function parseCookies(raw) {
  console.log('raw length =', raw ? raw.length : 0, '| head:', raw ? JSON.stringify(raw.slice(0, 40)) : 'null');
  if (!raw) return null;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return null;
    const map = {};
    for (const c of arr) map[c.name] = c.value;
    return map;
  } catch (e) {
    return null;
  }
}

async function checkOne(label, raw) {
  const m = parseCookies(raw);
  if (!m) return { label, ok: false, reason: 'cookie 解析失败' };
  if (!m.access_token) return { label, ok: false, reason: '缺少 access_token' };
  const cookie = `access_token=${m.access_token}; refresh_token=${m.refresh_token || ''}; device_id=${m.device_id || ''}`;
  try {
    const r = await fetch('https://otobanana.com/api/zeroto/otobanana/timeline/unread', {
      headers: { Cookie: cookie, Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    });
    return { label, ok: r.ok, reason: 'HTTP ' + r.status };
  } catch (e) {
    return { label, ok: false, reason: '请求失败: ' + e.message };
  }
}

(async () => {
  const results = [];
  results.push(await checkOne('主账号(2294594175)', process.env.C1));
  results.push(await checkOne('备用账号(1448305655)', process.env.C2));

  for (const r of results) console.log(`${r.label}: ${r.ok ? 'OK' : 'FAIL'} (${r.reason})`);

  const bad = results.filter((r) => !r.ok);
  if (bad.length === 0) {
    console.log('两个账号都正常');
    return;
  }

  const detail = bad.map((b) => `${b.label} ${b.reason}`).join('；');
  const msg = `⚠️ OTOBANANA 账号登录态失效：${detail}\n需要重新登录并更新 GitHub Secret（OTO_COOKIES / OTO_COOKIES_ALT）。\n注意：登录必须用可见浏览器手动完成，无头会被 reCAPTCHA 判定为自动化。`;
  try {
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT, text: msg }),
    });
  } catch (e) {
    console.log('alert send failed:', e.message);
  }
  console.error('账号失效: ' + detail);
  process.exit(1);
})();
