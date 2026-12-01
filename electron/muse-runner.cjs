// ============================================================================
// muse-runner.cjs — engine tạo ảnh thứ 3: Muse (Meta, muse.ai) qua web, tài khoản đăng nhập (không API).
// Selector + cách chờ kết quả lấy từ provider muse-web của Muse Studio / Kids Toon (đã chạy thật 11/2026).
//
// - playwright-core + channel 'chrome', profile RIÊNG (%APPDATA%/comfort-redesign/muse-profile).
// - Đăng nhập: hiện cửa sổ Chrome; chạy job: Chrome HEADLESS (muse.ai không chặn headless — đã test 21/11
//   ở Muse Studio) -> không cửa sổ, không icon taskbar.
// - Mỗi ảnh = 1 side chat MỚI (không lẫn kết quả), xếp hàng tuần tự như Gemini.
// ⚠️ Muse đổi giao diện thì sửa ở khối SEL.
// ============================================================================
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const MUSE_URL = 'https://muse.ai/';
const SEL = {
  switcher: '[data-testid="hatch-chat-switcher-trigger"]',
  newSideChat: '[data-testid="hatch-chat-compose"]',
  input: 'textarea[aria-label="Message"]',
  send: 'button[aria-label="Send"]',
  file: 'input[type="file"]',
  loggedIn: '[data-testid="hatch-nav-chat"], textarea[aria-label="Message"]',
};
const MAX_FILES = 4; // số file đính kèm tối đa đã thử OK trên Muse
const WORKING = /(is working|Creating|Checking|Verifying|Generating|Thinking|Working|Searching|Reading|Editing|Rendering|Uploading|Preparing|Processing|Finaliz|Analyz|Planning|Reviewing)/i;
const POLICY = /(vi phạm|chính sách|không phù hợp|nội dung nhạy cảm|policy|guidelines|not allowed|inappropriate)/i;
const BUSY = /(\b50[0234]\b|quá tải|overload|over capacity|server (is )?busy|temporar(il)?y unavailable|service unavailable|gặp sự cố|đang bận|thử lại sau|try again (later|in a)|something went wrong|internal (server )?error|failed to (create|generate))/i;
const CONFIRM_RE = /(\?\s*$|xác nhận|có muốn|should i|do you want|would you like|shall i|confirm|ok to proceed)/i;
const REFUSE = /(không (thể )?tạo được|không thể tạo|không hỗ trợ|can'?t (create|make|generate|help)|cannot (create|make|generate)|unable to|not able to|blocked)/i;
const QUOTA = /(limit|quota|out of (credits|tokens)|too many|hết lượt|giới hạn)/i;
const LOGIN_TIMEOUT_MS = 10 * 60000;
const IDLE_CLOSE_MS = 60000; // hết việc 1 phút -> đóng Chrome

const noop = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const err = (code, msg) => Object.assign(new Error(msg), { code });

let context = null, headless = null, queue = Promise.resolve(), closeTimer = null;

// UA của Chrome ẩn có chữ "HeadlessChrome" -> thay bằng UA Chrome thường cùng phiên bản (đọc thư mục cài Chrome).
function normalUA() {
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter(Boolean).map((r) => path.join(r, 'Google', 'Chrome', 'Application'));
  for (const r of roots) {
    try {
      const v = fs.readdirSync(r).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d)).sort((a, b) => parseInt(b) - parseInt(a))[0];
      if (v) return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v.split('.')[0]}.0.0.0 Safari/537.36`;
    } catch {}
  }
  return undefined;
}

// Chrome tắt không sạch -> lần sau tự khôi phục cửa sổ cũ; đặt lại exit_type trước khi mở.
function noSessionRestore(profileDir) {
  try {
    const f = path.join(profileDir, 'Default', 'Preferences');
    if (!fs.existsSync(f)) return;
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    p.profile = { ...(p.profile || {}), exit_type: 'Normal', exited_cleanly: true };
    fs.writeFileSync(f, JSON.stringify(p));
  } catch {}
}

async function ensureContext(profileDir, log, visible) {
  if (context && headless === !visible) return context;
  await close();
  fs.mkdirSync(profileDir, { recursive: true });
  noSessionRestore(profileDir);
  log(visible ? 'Mở Chrome (Muse) để đăng nhập…' : 'Mở Chrome ẩn (Muse)…');
  context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: !visible,
    viewport: visible ? null : { width: 1400, height: 900 }, // rộng -> Muse mở sẵn panel side chat
    userAgent: visible ? undefined : normalUA(),
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled', '--window-size=1400,900', '--hide-crash-restore-bubble'],
    timeout: 45000,
  });
  headless = !visible;
  context.on('close', () => { context = null; headless = null; });
  return context;
}

async function close() {
  const c = context;
  context = null; headless = null;
  try { await c?.close(); } catch {}
}
function cancelCloseTimer() { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } }
function scheduleClose() { cancelCloseTimer(); closeTimer = setTimeout(() => { close(); }, IDLE_CLOSE_MS); }

// Chạy fn trong hàng đợi chung (mọi thao tác Muse tuần tự); hết việc thì hẹn đóng Chrome.
function enqueue(fn) {
  cancelCloseTimer();
  const run = queue.then(async () => { cancelCloseTimer(); try { return await fn(); } finally { if (headless) scheduleClose(); } });
  queue = run.catch(noop);
  return run;
}

const isLoggedIn = (page) => page.locator(SEL.loggedIn).first().isVisible({ timeout: 1000 }).catch(() => false);

async function openMuse(url = MUSE_URL) {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator(`${SEL.loggedIn}, a[href*="login"], button:has-text("Log in")`).first().waitFor({ timeout: 30000 }).catch(() => {});
  return page;
}

async function openNewSideChat(page) {
  const btns = [page.locator(SEL.newSideChat).first(), page.getByRole('button', { name: /^\s*new side chat\s*$/i }).first()];
  const clickVisible = async (wait) => {
    const end = Date.now() + wait;
    do {
      for (const b of btns) if (await b.isVisible().catch(() => false)) { await b.click(); return true; }
      await page.waitForTimeout(500);
    } while (Date.now() < end);
    return false;
  };
  if (await clickVisible(8000)) return;
  await page.click(SEL.switcher, { timeout: 10000 }).catch(() => {});
  if (await clickVisible(15000)) return;
  throw new Error('Không tìm thấy nút "New side chat" trên Muse (giao diện Muse có thể đã đổi)');
}

// Đính file + chờ tải xong (đủ chip "Remove attachment", hết vòng xoay, nút Gửi bật). Mất file -> đính lại.
async function attach(page, files, log) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.locator(SEL.file).first().setInputFiles(files);
    const deadline = Date.now() + 120000;
    let stable = 0;
    while (Date.now() < deadline) {
      await page.waitForTimeout(1000);
      const st = await page.evaluate((sel) => {
        let box = document.querySelector(sel.input);
        for (let i = 0; i < 6 && box?.parentElement; i++) box = box.parentElement;
        const send = document.querySelector(sel.send);
        return {
          chips: box ? box.querySelectorAll('[aria-label="Remove attachment"]').length : 0,
          busy: box ? box.querySelectorAll('[role="progressbar"], [aria-busy="true"]').length : 0,
          sendOk: !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true',
        };
      }, SEL).catch(() => ({ chips: 0, busy: 0, sendOk: false }));
      if (!st.chips) break;
      if (st.chips >= files.length && !st.busy && st.sendOk) { if (++stable >= 2) return; } else stable = 0;
    }
    log(`Đính ảnh lên Muse chưa được (lần ${attempt}) — thử lại`);
  }
  throw new Error('Không đính kèm được ảnh lên Muse');
}

async function post(page, message, files, log) {
  const input = page.locator(SEL.input);
  await input.waitFor({ timeout: 30000 });
  await input.fill(message);
  if (files.length) await attach(page, files, log);
  if ((await input.inputValue()) !== message) await input.fill(message);
  await page.waitForTimeout(400);
  await page.locator(SEL.send).click();
  const OWN = /\/thread\/(?!new)[\w-]+/;
  await page.waitForURL((u) => OWN.test(String(u)), { timeout: 30000 }).catch(() => {});
  if (!page.__threadUrl && OWN.test(page.url())) page.__threadUrl = page.url();
}

const statusOf = (page) => page.evaluate(() => {
  const m = document.body.innerText.match(/(?:^|\n)Muse\n([^\n]{3,60})\n/);
  return m && !/^\d{1,2}:\d{2}/.test(m[1]) ? m[1] : '';
}).catch(() => '');

// Muse đang làm -> ô soạn tin có nút Dừng (nút micro "Dictate a message" KHÔNG phải nút Dừng).
const hasStopButton = (page) => page.evaluate((sel) => {
  let box = document.querySelector(sel);
  for (let i = 0; i < 6 && box?.parentElement; i++) box = box.parentElement;
  const IDLE = /^(attach file|send|dictate a message)$|dictat|voice|micro|mic\b|record|emoji/i;
  return !!box && [...box.querySelectorAll('button')].some((b) => {
    const l = (b.getAttribute('aria-label') || b.innerText || '').trim();
    return /stop|dừng|cancel|huỷ|hủy|interrupt/i.test(l) || (l && !IDLE.test(l));
  });
}, SEL.input).catch(() => false);

const lastReply = (page, marker) => page.evaluate((marker) => {
  const t = document.body.innerText;
  const i = t.lastIndexOf(marker);
  let s = i >= 0 ? t.slice(i + marker.length) : t.slice(-600);
  for (const end of ['\nMuse\nConnected', '\nMessage\n']) { const j = s.indexOf(end); if (j >= 0) s = s.slice(0, j); }
  return s.replace(/\s+/g, ' ').trim().slice(0, 300);
}, marker).catch(() => '');

async function scrollToEnd(page) {
  await page.evaluate(() => {
    document.querySelectorAll('*').forEach((el) => {
      if (el.scrollHeight > el.clientHeight + 50 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
    });
  }).catch(() => {});
}

// Ảnh kết quả: nút "Open …" có <img>, chỉ nhận cái nằm SAU dòng cuối tin nhắn mình gửi (mốc riêng mỗi lần).
async function findImage(page, marker, before = []) {
  await scrollToEnd(page);
  await page.waitForTimeout(800);
  return page.evaluate(({ marker, before }) => {
    let anchor = null;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (n.nodeValue.includes(marker)) anchor = n; // lần xuất hiện cuối
    if (!anchor) return null;
    for (const b of document.querySelectorAll('[role="button"][aria-label^="Open"], button[aria-label^="Open"]')) {
      if (!(anchor.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (/animated video/i.test(b.getAttribute('aria-label') || '')) continue;
      const img = b.querySelector('img');
      const src = img && (img.currentSrc || img.src);
      if (src && !before.includes(src)) {
        document.querySelectorAll('[data-cr-hit]').forEach((x) => x.removeAttribute('data-cr-hit'));
        b.setAttribute('data-cr-hit', '1'); // để bấm mở đúng ảnh này
        return { name: b.getAttribute('aria-label'), src };
      }
    }
    return null;
  }, { marker, before }).catch(() => null);
}

// Ảnh trong chat chỉ là thumbnail (~498px). Bấm "Open …" -> khung xem ([role=dialog]) có ảnh gốc (1600px, thử 01/12/2026).
// Trả src ảnh lớn nhất trong khung xem; không thấy thì dùng thumbnail.
async function fullImageSrc(page, hit, log) {
  try {
    await page.locator('[data-cr-hit]').first().click({ timeout: 10000 });
    for (const end = Date.now() + 20000; Date.now() < end;) {
      await page.waitForTimeout(1000);
      const big = await page.evaluate((thumb) => [...document.querySelectorAll('[role="dialog"] img')]
        .filter((im) => im.complete && im.naturalWidth > 600 && (im.currentSrc || im.src) !== thumb)
        .sort((a, b) => b.naturalWidth - a.naturalWidth)
        .map((im) => ({ src: im.currentSrc || im.src, w: im.naturalWidth, h: im.naturalHeight }))[0] || null, hit.src);
      if (big) { log(`Muse: ảnh gốc ${big.w}×${big.h}.`); return big.src; }
    }
  } catch (e) { log(`Muse: chưa mở được ảnh gốc (${e.message || e})`); }
  log('⚠️ Muse: không lấy được ảnh gốc — dùng ảnh thu nhỏ.');
  return hit.src;
}

async function waitImage(page, o, log) {
  const t0 = Date.now();
  let idleSince = 0, lastReload = Date.now(), finalCheck = false, confirms = 0, lastStatus = '';
  for (;;) {
    if (page.isClosed()) throw new Error('Tab Muse đã đóng');
    if (Date.now() - t0 > 15 * 60000) throw new Error('Muse quá 15 phút chưa trả ảnh');
    const hit = await findImage(page, o.marker, o.before);
    if (hit) return hit;
    const status = await statusOf(page);
    if (status && status !== lastStatus) { log(`Muse: ${status}`); lastStatus = status; }
    const elapsed = Date.now() - t0;
    if (WORKING.test(status) || (await hasStopButton(page)) || elapsed < 20000) idleSince = 0;
    else if (!idleSince) idleSince = Date.now();
    if (idleSince && Date.now() - idleSince > 12000) {
      const reply = await lastReply(page, o.marker);
      if (reply) {
        if (POLICY.test(reply)) throw err('REFUSED', `Muse từ chối: ${reply}`);
        if (BUSY.test(reply)) throw err('BUSY', `Muse đang quá tải, thử lại sau: ${reply.slice(0, 160)}`);
        if (CONFIRM_RE.test(reply) && confirms < 2) {
          confirms++;
          log(`Muse hỏi lại ("${reply.slice(0, 80)}") — tự trả lời "có".`);
          await post(page, `Yes — create the image now exactly as requested above, do not ask again. Return exactly 1 image. ${o.marker}`, [], log);
          idleSince = 0; finalCheck = false;
          continue;
        }
        if (REFUSE.test(reply)) throw err('REFUSED', `Muse từ chối: ${reply}`);
      }
    }
    if (idleSince && Date.now() - idleSince > 90000) {
      if (finalCheck) {
        const reply = await lastReply(page, o.marker);
        throw err(QUOTA.test(reply) ? 'MUSE_LIMIT' : 'NO_RESULT', `Muse không trả ảnh: ${reply || '(không có trả lời)'}`);
      }
      finalCheck = true; lastReload = 0;
    }
    // Kết quả Muse đẩy lên ngầm, trang đang mở không tự hiện -> tải lại định kỳ.
    if (elapsed > 45000 && Date.now() - lastReload > 30000) {
      if (page.__threadUrl && page.url() !== page.__threadUrl) await page.goto(page.__threadUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      else await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await page.locator(SEL.input).waitFor({ timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(2500);
      lastReload = Date.now();
      continue;
    }
    await sleep(3000);
  }
}

function writeTempImages(images, dir) {
  fs.mkdirSync(dir, { recursive: true });
  return images.slice(0, MAX_FILES).map((im, i) => {
    const ext = (/image\/(\w+)/.exec(im.mimeType || '')?.[1] || 'png').replace('jpeg', 'jpg');
    const f = path.join(dir, `muse-in-${Date.now()}-${i + 1}.${ext}`);
    fs.writeFileSync(f, Buffer.from(im.base64, 'base64'));
    return f;
  });
}

async function generateOnce({ prompt, images = [], downloadDir, ratio = '1:1' }, log) {
  const page = await openMuse();
  const files = writeTempImages(images, downloadDir);
  try {
    if (!(await isLoggedIn(page))) throw new Error('Muse chưa đăng nhập — mở ⚙ Cài đặt → Tài khoản & mức dùng → Muse → Đăng nhập.');
    await page.waitForSelector('[data-testid="hatch-side-chats-panel-loading"]', { state: 'detached', timeout: 20000 }).catch(() => {});
    await openNewSideChat(page);
    await page.waitForURL(/\/thread\//, { timeout: 15000 }).catch(() => {});
    await page.locator(SEL.input).waitFor({ timeout: 30000 });
    await page.waitForTimeout(2000);
    const marker = `Request ${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}.`;
    const message = [
      'Create exactly 1 image right now — do not ask questions, do not explain, do not make a video.',
      `Aspect ratio ${ratio === '4:5' ? '4:5 (portrait)' : '1:1 (square)'}.`,
      prompt,
      `Return exactly 1 image. ${marker}`, // mốc cuối tin nhắn: chỉ nhận ảnh nằm sau mốc này
    ].join('\n');
    log(`Muse: gửi yêu cầu (${files.length} ảnh đính kèm)…`);
    await post(page, message, files, log);
    // Ảnh mình đính kèm cũng hiện thành nút "Open …" trong tin nhắn -> ghi lại để không nhận nhầm làm kết quả.
    await page.waitForTimeout(2500);
    const before = [];
    for (let h = await findImage(page, marker); h && before.length < MAX_FILES; h = await findImage(page, marker, before)) before.push(h.src);
    const hit = await waitImage(page, { marker, before }, log);
    await page.waitForTimeout(1500);
    const src = await fullImageSrc(page, hit, log);
    // Muse trả webp -> đổi sang PNG ngay trong trang (app cắt tỉ lệ bằng nativeImage, không đọc được webp).
    const r = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      const b = await new Promise((ok) => c.toBlob(ok, 'image/png'));
      return await new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok({ size: b.size, w: c.width, h: c.height, data: fr.result.split(',')[1] }); fr.readAsDataURL(b); });
    }, src);
    if (!r.size) throw new Error('Ảnh Muse tải về rỗng');
    const out = path.join(downloadDir, `muse-${Date.now()}.png`);
    fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
    log(`Muse: đã tải ảnh ${r.w}×${r.h} (${Math.round(r.size / 1024)} KB).`);
    return { path: out, threadUrl: page.__threadUrl || null };
  } finally {
    files.forEach((f) => { try { fs.unlinkSync(f); } catch {} });
    await page.close().catch(() => {});
  }
}

/**
 * Việc chỉ cần CHỮ (bước phân tích): side chat mới, đính ảnh, gửi prompt + mốc riêng ở cuối; trả lời = chữ nằm SAU mốc.
 * Xong khi Muse hết "đang làm" và chữ đứng yên ~9s -> { reply, blocks: [] }.
 */
async function askOnce({ prompt, images = [], downloadDir }, log) {
  const page = await openMuse();
  const files = writeTempImages(images, downloadDir);
  try {
    if (!(await isLoggedIn(page))) throw new Error('Muse chưa đăng nhập — mở ⚙ Cài đặt → Tài khoản & mức dùng → Muse → Đăng nhập.');
    await page.waitForSelector('[data-testid="hatch-side-chats-panel-loading"]', { state: 'detached', timeout: 20000 }).catch(() => {});
    await openNewSideChat(page);
    await page.waitForURL(/\/thread\//, { timeout: 15000 }).catch(() => {});
    await page.locator(SEL.input).waitFor({ timeout: 30000 });
    await page.waitForTimeout(2000);
    const marker = `Request ${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}.`;
    await post(page, `${prompt}\n\n${marker}`, files, log);
    log('Muse đang phân tích…');
    const t0 = Date.now();
    let last = '', still = 0, lastReload = Date.now(), lastStatus = '';
    while (Date.now() - t0 < 20 * 60000) {
      await sleep(3000);
      if (page.isClosed()) throw new Error('Tab Muse đã đóng');
      const status = await statusOf(page);
      if (status && status !== lastStatus) { log(`Muse: ${status}`); lastStatus = status; }
      const busy = WORKING.test(status) || (await hasStopButton(page));
      const text = await page.evaluate((m) => { const t = document.body.innerText; const i = t.lastIndexOf(m); return i >= 0 ? t.slice(i + m.length) : ''; }, marker).catch(() => '');
      const reply = text.split(/\nMuse\nConnected|\nMessage\n/)[0].trim();
      if (reply && !reply.includes('{') && reply.length < 500 && !busy) {
        if (POLICY.test(reply)) throw err('REFUSED', `Muse từ chối: ${reply.slice(0, 200)}`);
        if (BUSY.test(reply)) throw err('BUSY', `Muse đang quá tải, thử lại sau: ${reply.slice(0, 160)}`);
        if (QUOTA.test(reply)) throw err('MUSE_LIMIT', `Muse báo hết lượt: ${reply.slice(0, 160)}`);
      }
      if (reply && !busy && Date.now() - t0 > 15000 && reply === last) { if (++still >= 3) return { reply, blocks: [] }; } else still = 0;
      last = reply;
      // Trả lời Muse đẩy lên ngầm -> lâu chưa thấy gì thì tải lại trang.
      if (!reply && Date.now() - t0 > 60000 && Date.now() - lastReload > 45000) {
        if (page.__threadUrl) await page.goto(page.__threadUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await page.locator(SEL.input).waitFor({ timeout: 30000 }).catch(() => {});
        lastReload = Date.now();
      }
    }
    throw new Error('Hết thời gian chờ Muse phân tích.');
  } finally {
    files.forEach((f) => { try { fs.unlinkSync(f); } catch {} });
    await page.close().catch(() => {});
  }
}
function ask(payload, log = noop) {
  return enqueue(async () => { await ensureContext(payload.profileDir, log, false); return askOnce(payload, log); });
}

/** Tạo 1 ảnh NGẦM (headless). payload: { profileDir, downloadDir, prompt, images:[{base64,mimeType}], ratio }. */
function generate(payload, log = noop) {
  return enqueue(async () => {
    await ensureContext(payload.profileDir, log, false);
    return generateOnce(payload, log);
  });
}

/** Hiện Chrome để đăng nhập / đổi tài khoản Muse; đăng nhập ổn định 5s thì tự đóng. */
function prepare(payload, log = noop) {
  return enqueue(async () => {
    await ensureContext(payload.profileDir, log, true);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(MUSE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    log('Cửa sổ Muse đã mở — đăng nhập (hoặc đổi tài khoản). Sẽ tự đóng sau khi xác nhận.');
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    let since = 0;
    while (Date.now() < deadline && !page.isClosed()) {
      if (await isLoggedIn(page)) { if (!since) since = Date.now(); if (Date.now() - since >= 5000) break; } else since = 0;
      await page.waitForTimeout(1500);
    }
    const ok = !!since && !page.isClosed();
    log(ok ? '✅ Đã đăng nhập Muse — từ giờ chạy ẩn.' : 'Chưa đăng nhập Muse (hết giờ chờ hoặc đã đóng cửa sổ).');
    await close();
    return { loggedIn: ok };
  });
}

/** Kiểm tra ngầm đã đăng nhập Muse chưa. */
function checkLogin(payload, log = noop) {
  return enqueue(async () => {
    await ensureContext(payload.profileDir, log, false);
    const page = await openMuse();
    try {
      let ok = false;
      for (const end = Date.now() + 20000; Date.now() < end && !ok;) { ok = await isLoggedIn(page); if (!ok) await page.waitForTimeout(1500); }
      return { loggedIn: ok };
    } finally { await page.close().catch(() => {}); }
  });
}

module.exports = { generate, ask, prepare, checkLogin, close, MAX_FILES };
