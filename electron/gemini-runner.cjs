// ============================================================================
// gemini-runner.cjs — điều khiển Gemini web (gemini.google.com) bằng Playwright.
// (Lấy từ app Design Transfer 2 — đã chạy ổn; Comfort Redesign dùng làm engine tạo mockup thứ 2 cạnh ChatGPT.)
//
// Dùng TÀI KHOẢN GOOGLE (gói AI Pro/Ultra) để tạo ảnh bằng Nano Banana Pro
// -> đỡ tốn API. Chỉ thao tác như người dùng (click/fill/upload), KHÔNG gọi API nội bộ.
//
// - playwright-core + channel 'chrome', profile RIÊNG (đăng nhập 1 lần, nhớ mãi).
// - Login thì hiện cửa sổ; xong chạy NGẦM (cửa sổ đẩy off-screen — Google cũng chặn headless).
// - Hàng đợi -> các lần generate chạy tuần tự. Ảnh trả về app.
//
// ⚠️ UI Gemini hay đổi -> selector gom ở khối SEL.
// ============================================================================
const { chromium } = require('playwright-core');
const { hidePage } = require('./taskbar-hide.cjs'); // ẩn biểu tượng Chrome chạy ngầm khỏi taskbar
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// ----------------------------- CONFIG (chỉnh ở đây) -------------------------
const GEMINI_URL = process.env.GEMINI_WEB_URL || 'https://gemini.google.com/app';
// Chạy ngầm = Chrome HEADLESS (không cửa sổ, không icon taskbar), UA thường. Google từng chặn headless -> nếu ở
// chế độ ẩn thấy "chưa đăng nhập" thì tự thử lại bằng cửa sổ ngoài màn hình + gỡ icon taskbar (headlessBad).
const RUN_HEADLESS = true;
const { normalUA } = require('./chrome-ua.cjs');
let headlessNow = false, headlessBad = false, profileNow = '';
const ALWAYS_VISIBLE = false; // true = luôn hiện cửa sổ (quan sát khi tạo ảnh); false = chạy ngầm (chỉ hiện khi login)

const SEL = {
  // Ô soạn câu lệnh (rich-textarea contenteditable).
  promptInput: [
    'rich-textarea div[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    'textarea',
  ],
  // Dấu hiệu CHƯA đăng nhập (Gemini bắt buộc login).
  signIn: ['a[href*="ServiceLogin"]', 'a[href*="signin"]', 'a:has-text("Sign in")', 'button:has-text("Sign in")', 'a:has-text("Đăng nhập")', 'button:has-text("Đăng nhập")'],
  // Nút "New chat" để bắt đầu cuộc mới (sạch ngữ cảnh).
  newChat: ['button[aria-label*="New chat" i]', 'a[aria-label*="New chat" i]', 'button[aria-label*="trò chuyện mới" i]', 'button:has-text("New chat")'],
  // Nút "Trò chuyện tạm thời" (Temporary chat) -> KHÔNG lưu lịch sử.
  tempChat: [
    '[aria-label*="tạm thời" i]',
    '[aria-label*="temporary chat" i]',
    '[aria-label*="temporary" i]',
    'button:has-text("Trò chuyện tạm thời")',
    'button:has-text("Temporary chat")',
  ],
  // Nút mở menu đổi model (aria-label thật: "Mở công cụ chọn chế độ, hiện tại là Flash").
  modelSwitcher: ['[aria-label*="chọn chế độ" i]', '[aria-label*="choose mode" i]', 'button[aria-label*="model" i]'],
  // Input file để upload ảnh (thường ẩn; Gemini 11/2026 chỉ tạo input SAU khi bấm "+": ưu tiên ô nhận ảnh).
  fileInput: ['input[type="file"][accept*="image"]', 'input[type="file"]'],
  // Nút "+" mở menu thêm tệp/ảnh.
  attachBtn: [
    '[aria-label*="Nội dung tải lên" i]', // Gemini 11/2026: "Nội dung tải lên và công cụ"
    '[aria-label*="Upload" i][aria-label*="tool" i]',
    'button[aria-label*="Thêm" i]',
    'button[aria-label*="tệp" i]',
    'button[aria-label*="Add files" i]',
    'button[aria-label*="Add" i]',
    'button[aria-label*="upload" i]',
    'button[aria-label*="attach" i]',
    'button[aria-label*="More" i]',
    'button:has-text("add")', // icon Material Symbols "add" (dấu +)
  ],
  // Mục "Tải tệp lên" trong menu "+".
  uploadMenuItem: [
    '[role="menuitem"]:has-text("Tải tệp lên")',
    '[role="menuitem"]:has-text("Tải tệp")',
    '[role="menuitem"]:has-text("Upload files")',
    'button:has-text("Tải tệp lên")',
    'button:has-text("Upload files")',
    '[role="menuitem"]:has-text("tệp")',
  ],
  // Nút gửi.
  sendBtn: ['button[aria-label*="Send" i]', 'button[aria-label*="Gửi" i]', 'button.send-button', 'button[mattooltip*="Send" i]'],
  // Ảnh kết quả trong câu trả lời (Gemini render ảnh sinh ra trong response).
  resultImage: [
    'img[src*="googleusercontent"]',
    'message-content img',
    'response-element img',
    'img[alt*="Generated" i]',
  ],
  // Nút tải ảnh (thanh công cụ hiện khi hover ảnh kết quả).
  downloadBtn: ['button[aria-label*="Tải xuống" i]', 'button[aria-label*="Download" i]', 'button[aria-label*="Tải" i]', '[aria-label*="Download" i]', 'a[download]'],
  // Nút mở/hiện panel danh sách cuộc trò chuyện (khi sidebar đang thu gọn).
  mainMenu: ['button[aria-label*="Menu chính" i]', 'button[aria-label*="Main menu" i]', 'button[aria-label*="mở trình đơn" i]', 'button[aria-label*="expand" i]'],
  // 1 mục cuộc trò chuyện trong sidebar (cuộc mới nhất nằm trên cùng).
  convItem: ['[data-test-id="conversation"]', '.conversation-items-container .conversation', '.conversation-list .conversation', 'div[role="listitem"]'],
  // Nút "Tùy chọn khác" (...) của 1 cuộc — hiện khi hover.
  convOptions: ['button[aria-label*="Tùy chọn khác" i]', 'button[aria-label*="More options" i]', 'button[aria-label*="tùy chọn" i]', 'button[aria-label*="options" i]'],
  // Mục "Xoá" trong menu của cuộc.
  deleteItem: ['[role="menuitem"]:has-text("Xoá")', '[role="menuitem"]:has-text("Xóa")', '[role="menuitem"]:has-text("Delete")', 'button:has-text("Xoá")', 'button:has-text("Delete")'],
  // Nút xác nhận trong hộp thoại xoá.
  deleteConfirm: ['[data-test-id="confirm-button"]', 'mat-dialog-container button:has-text("Xoá")', 'mat-dialog-container button:has-text("Delete")', 'button:has-text("Xoá")', 'button:has-text("Xóa")', 'button:has-text("Delete")'],
};

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const RESULT_TIMEOUT_MS = 4 * 60 * 1000;
const SLOW_MO_MS = 120;
const LOGIN_GRACE_MS = 8000; // đã đăng nhập rồi vẫn chờ chừng này để user kịp ĐỔI TÀI KHOẢN
const CLOSE_IDLE_MS = 6000;  // xong hết, hàng đợi rảnh -> tự đóng cửa sổ sau chừng này
// ---------------------------------------------------------------------------

let context = null;
let page = null;
let queue = Promise.resolve();
let closeTimer = null; // hẹn giờ tự đóng cửa sổ khi rảnh
const noop = () => {};

function cancelCloseTimer() { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } }
function scheduleCloseTimer(log) {
  cancelCloseTimer();
  closeTimer = setTimeout(() => {
    closeTimer = null;
    log('Hoàn tất — tự đóng cửa sổ Chrome.');
    close().catch(() => {});
  }, CLOSE_IDLE_MS);
}

async function firstVisible(scope, candidates, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of candidates) {
      const loc = scope.locator(sel).first();
      try { if (await loc.isVisible()) return loc; } catch {}
    }
    await scope.waitForTimeout(300);
  }
  return null;
}

async function firstPresent(scope, candidates) {
  for (const sel of candidates) {
    const loc = scope.locator(sel).first();
    try { if (await loc.count()) return loc; } catch {}
  }
  return null;
}

/** ĐÃ đăng nhập = không ở accounts.google.com + KHÔNG còn chữ "Sign in" + có ô soạn. */
async function isLoggedIn() {
  if (page.url().includes('accounts.google.com')) return false;
  await page.waitForTimeout(1200); // chờ trang render nút Sign in / ô soạn
  // Logged-out: Gemini luôn có chữ "Sign in" (nút góc phải) hoặc "Sign in to try tools".
  try { if (await page.getByText(/sign\s*in/i).first().isVisible()) return false; } catch {}
  for (const sel of SEL.signIn) {
    try { if (await page.locator(sel).first().isVisible()) return false; } catch {}
  }
  return !!(await firstVisible(page, SEL.promptInput, 2500));
}

async function withRetry(label, fn, log, tries = 3) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(); }
    catch (e) {
      lastErr = e;
      log(`[retry ${i}/${tries}] ${label}: ${e.message || e}`);
      if (page) await page.waitForTimeout(1000 * i);
    }
  }
  throw new Error(`${label} thất bại sau ${tries} lần: ${lastErr?.message || lastErr}`);
}

function writeTempImages(images) {
  const dir = path.join(os.tmpdir(), 'comfort-redesign-gemini');
  fs.mkdirSync(dir, { recursive: true });
  return images.map((im, i) => {
    const ext = (im.mimeType?.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const p = path.join(dir, `ref-${Date.now()}-${i}.${ext}`);
    fs.writeFileSync(p, Buffer.from(im.base64, 'base64'));
    return p;
  });
}

/**
 * Hồ sơ Chrome: tắt "khôi phục phiên" (app tắt giữa chừng -> Chrome tự mở lại cửa sổ cũ) và trạng thái phóng to
 * (chạy ngầm mà cửa sổ phóng to là hiện lên màn hình). Giống runner ChatGPT.
 */
function prepareProfile(profileDir, hidden) {
  const f = path.join(profileDir, 'Default', 'Preferences');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.profile = { ...(j.profile || {}), exit_type: 'Normal', exited_cleanly: true };
    j.session = { ...(j.session || {}), restore_on_startup: 5 };
    if (hidden && j.browser?.window_placement) j.browser.window_placement.maximized = false;
    fs.writeFileSync(f, JSON.stringify(j));
  } catch {}
  for (const d of ['Sessions', 'Sessions_Encrypted']) {
    const dir = path.join(profileDir, 'Default', d);
    try { for (const x of fs.readdirSync(dir)) fs.rmSync(path.join(dir, x), { force: true, recursive: true }); } catch {}
  }
}

/** Mở Chrome + profile riêng cho Gemini. visible=true để đăng nhập; false = chạy ngầm. */
async function ensureContext(profileDir, log, visible) {
  if (context) return;
  const wantVisible = visible || ALWAYS_VISIBLE; // (debug) ép hiện cửa sổ
  const headless = !wantVisible && RUN_HEADLESS && !headlessBad;
  log(wantVisible ? 'Mở Chrome (hiện cửa sổ)…' : `Chạy Gemini NGẦM (${headless ? 'Chrome ẩn hoàn toàn' : 'cửa sổ ngoài màn hình'})…`);
  fs.mkdirSync(profileDir, { recursive: true });
  prepareProfile(profileDir, !wantVisible);
  const args = wantVisible
    ? ['--window-position=60,40', '--window-size=1280,860', '--disable-blink-features=AutomationControlled', '--hide-crash-restore-bubble']
    : ['--disable-blink-features=AutomationControlled', '--hide-crash-restore-bubble',
       ...(headless ? [] : ['--window-position=-32000,-32000', '--window-size=1366,900'])];
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless,
      viewport: headless ? { width: 1366, height: 900 } : null,
      ...(headless ? { userAgent: normalUA() } : {}),
      acceptDownloads: true,
      slowMo: SLOW_MO_MS,
      chromiumSandbox: true,
      args,
      timeout: 45000,
    });
  } catch (e) {
    log(`❌ Mở Chrome thất bại: ${e.message || e}`);
    log('→ Nếu còn cửa sổ Chrome do app mở trước đó, hãy đóng nó rồi thử lại.');
    throw e;
  }
  page = context.pages()[0] || (await context.newPage());
  context.on('close', () => { context = null; page = null; });
  headlessNow = headless; profileNow = profileDir;
  if (!wantVisible && !headless) await hidePage(page, log);
}

/**
 * Chế độ ẩn (headless) thấy "chưa đăng nhập" -> có thể do Google chặn headless: mở lại bằng cửa sổ ngoài màn hình
 * (gỡ icon taskbar) rồi kiểm tra lại. Đăng nhập được -> nhớ headlessBad cho cả phiên app. Trả true nếu đã đăng nhập.
 */
async function retryWindowed(log, waitMs = 20000) {
  if (!headlessNow) return false;
  log('Gemini ở chế độ ẩn chưa thấy đăng nhập — thử lại bằng cửa sổ ngoài màn hình…');
  headlessBad = true;
  const dir = profileNow;
  await close();
  await ensureContext(dir, log, false);
  await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  for (const end = Date.now() + waitMs; Date.now() < end;) { if (await isLoggedIn()) { log('Gemini không nhận chế độ ẩn — từ giờ dùng cửa sổ ngoài màn hình (đã gỡ icon taskbar).'); return true; } await page.waitForTimeout(1500); }
  headlessBad = false; // không phải do headless: tài khoản thật sự chưa đăng nhập
  return false;
}

/** Mở Gemini + đảm bảo đã đăng nhập. */
async function ensureGeminiReady(log, waitForLogin) {
  try {
    await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) {
    log(`⚠️ Không mở được Gemini: ${e.message || e}`);
  }
  if (await isLoggedIn()) { log('Gemini sẵn sàng (đã đăng nhập).'); return; }
  if (!waitForLogin && (await retryWindowed(log))) return;

  if (!waitForLogin) {
    throw new Error('Gemini chưa đăng nhập hoặc phiên đã hết hạn — vào ⚙ Cài đặt → Tài khoản & mức dùng → Gemini → Đăng nhập.');
  }
  log('⚠️ Hãy ĐĂNG NHẬP Google trong cửa sổ Chrome. Đang chờ… (cửa sổ tự đóng khi xác nhận đã đăng nhập)');
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isLoggedIn()) { log('✅ Đã xác nhận đăng nhập.'); return; }
    await page.waitForTimeout(2000);
  }
  throw new Error('Hết thời gian chờ đăng nhập Gemini.');
}

/** Chọn model trên Gemini web theo tên (khớp text trong menu). Bỏ qua nếu không thấy. */
async function selectModel(modelText, log) {
  if (!modelText) return;
  try {
    const sw = await firstVisible(page, SEL.modelSwitcher, 4000);
    if (!sw) { log(`Không thấy nút đổi model — dùng model mặc định (cần "${modelText}").`); return; }
    await sw.click();
    await page.waitForTimeout(500);
    // chỉ tìm trong các mục của menu (nút đổi chế độ cũng chứa tên chế độ đang chọn -> bấm nhầm là đóng menu)
    const item = page.locator(`[role="menuitemradio"]:has-text("${modelText}"), [role="menuitem"]:has-text("${modelText}"), [role="option"]:has-text("${modelText}")`).first();
    if (await item.isVisible().catch(() => false)) { await item.click(); log(`Đã chọn model: ${modelText}`); }
    else { log(`Không thấy model "${modelText}" trong menu — dùng mặc định.`); await page.keyboard.press('Escape').catch(() => {}); }
  } catch (e) { log(`Bỏ qua chọn model: ${e.message || e}`); }
}

/** Lấy bounding box của ô soạn câu lệnh. */
async function getPromptBox() {
  for (const sel of SEL.promptInput) {
    try { const b = await page.locator(sel).first().boundingBox(); if (b) return b; } catch {}
  }
  return null;
}

/** Bấm nút "+": (a) selector -> (b) nút ngay bên trái ô soạn cùng hàng -> (c) toạ độ. */
async function clickPlusButton(log) {
  const bySel = await firstVisible(page, SEL.attachBtn, 4000);
  if (bySel) { await bySel.click(); log('Đã bấm "+" (selector).'); return true; }

  const okStruct = await page.evaluate((sels) => {
    const input = sels.map((s) => document.querySelector(s)).find(Boolean)
      || document.querySelector('[contenteditable="true"], textarea');
    if (!input) return false;
    const r = input.getBoundingClientRect();
    let best = null, bestDx = 1e9;
    for (const b of document.querySelectorAll('button, [role="button"]')) {
      const rb = b.getBoundingClientRect();
      if (!rb.width) continue;
      const sameRow = Math.abs((rb.top + rb.bottom) / 2 - (r.top + r.bottom) / 2) < 40;
      const dx = r.left - rb.right;
      if (sameRow && dx >= -12 && dx < bestDx) { bestDx = dx; best = b; }
    }
    if (best) { best.click(); return true; }
    return false;
  }, SEL.promptInput).catch(() => false);
  if (okStruct) { log('Đã bấm "+" (cấu trúc).'); return true; }

  const box = await getPromptBox();
  if (box) {
    const x = Math.max(8, box.x - 30), y = box.y + box.height / 2;
    log(`Bấm "+" theo toạ độ (${Math.round(x)}, ${Math.round(y)}).`);
    await page.mouse.click(x, y);
    return true;
  }
  return false;
}

/** Đính kèm ảnh vào ô soạn Gemini: input sẵn -> hoặc "+" -> "Tải tệp lên" (bắt cả file dialog). */
async function attachImages(imagePaths, log) {
  // 1) input[type=file] có sẵn?
  let input = await firstPresent(page, SEL.fileInput);
  if (input) { await input.setInputFiles(imagePaths); log(`Đã đính kèm ${imagePaths.length} ảnh.`); return; }

  // 2) Bấm nút "+" (selector -> cấu trúc -> toạ độ).
  if (!(await clickPlusButton(log))) {
    throw new Error('Không bấm được nút "+" để đính kèm.');
  }
  await page.waitForTimeout(800);

  // 2b) Gemini 11/2026: bấm "+" xong là có sẵn ô nhận ảnh (accept image/*) -> đưa file thẳng vào, đóng menu.
  const imgInput = page.locator('input[type="file"][accept*="image"]').first();
  if (await imgInput.count().catch(() => 0)) {
    await imgInput.setInputFiles(imagePaths);
    await page.keyboard.press('Escape').catch(() => {});
    log(`Đã đính kèm ${imagePaths.length} ảnh.`);
    return;
  }

  // 3) Click "Tải tệp lên" -> bắt hộp chọn file (filechooser) hoặc input ẩn.
  const uploadItem = await firstVisible(page, SEL.uploadMenuItem, 5000);
  if (uploadItem) {
    try {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 8000 }),
        uploadItem.click(),
      ]);
      await chooser.setFiles(imagePaths);
      log(`Đã đính kèm ${imagePaths.length} ảnh (hộp chọn file).`);
      return;
    } catch {
      input = await firstPresent(page, SEL.fileInput);
      if (input) { await input.setInputFiles(imagePaths); log(`Đã đính kèm ${imagePaths.length} ảnh.`); return; }
    }
  }

  // 4) Fallback: input xuất hiện sau khi mở menu.
  input = await firstPresent(page, SEL.fileInput);
  if (input) { await input.setInputFiles(imagePaths); log(`Đã đính kèm ${imagePaths.length} ảnh.`); return; }
  throw new Error('Không tìm thấy cách đính kèm ảnh (nút "+"/Tải tệp lên).');
}

/**
 * Xoá ĐÚNG cuộc vừa tạo (cuộc mới nhất = item trên cùng sidebar) -> không lưu lịch sử.
 * An toàn cho tài khoản dùng chung: sau khi xoá kiểm tra URL đã rời convId.
 */
async function deleteCurrentChat(log) {
  try {
    const m = page.url().match(/\/app\/([\w-]{6,})/i);
    const convId = m ? m[1] : null;
    if (!convId) { log('Cuộc đang mở không có id (có thể là chat tạm thời) — bỏ qua xoá.'); return; }

    // Mở panel danh sách cuộc nếu đang thu gọn.
    if (!(await firstPresent(page, SEL.convItem))) {
      const menu = await firstVisible(page, SEL.mainMenu, 3000);
      if (menu) { await menu.click(); await page.waitForTimeout(1000); }
    }

    const items = page.locator(SEL.convItem.join(', '));
    const n = await items.count().catch(() => 0);
    if (!n) { log('Không thấy danh sách cuộc trong sidebar — bỏ qua xoá.'); return; }

    // Cuộc vừa tạo là cuộc MỚI NHẤT -> item đầu tiên.
    const first = items.first();
    await first.scrollIntoViewIfNeeded().catch(() => {});
    await first.hover().catch(() => {});
    await page.waitForTimeout(400);
    let opened = false;
    const opt = first.locator(SEL.convOptions.join(', ')).first();
    if (await opt.isVisible().catch(() => false)) { await opt.click(); opened = true; }
    else {
      // fallback: bấm nút cuối trong item (thường là "...").
      opened = await first.evaluate((el) => {
        const b = el.querySelectorAll('button'); if (!b.length) return false;
        b[b.length - 1].click(); return true;
      }).catch(() => false);
    }
    if (!opened) { log('Không mở được menu "..." của cuộc — bỏ qua xoá.'); return; }
    await page.waitForTimeout(500);

    const del = await firstVisible(page, SEL.deleteItem, 3000);
    if (!del) { log('Không thấy mục Xoá.'); await page.keyboard.press('Escape').catch(() => {}); return; }
    await del.click();
    await page.waitForTimeout(500);

    const cf = await firstVisible(page, SEL.deleteConfirm, 3000);
    if (cf) { await cf.click(); await page.waitForTimeout(1000); }
    else { log('Không thấy nút xác nhận Xoá.'); return; }

    // Xoá cuộc đang mở -> Gemini điều hướng rời convId. Nếu URL vẫn còn id -> cảnh báo.
    if (page.url().includes(convId)) log('⚠️ Đã bấm xoá nhưng URL vẫn còn cuộc — kiểm tra lại.');
    else log('Đã xoá cuộc trò chuyện (không lưu lịch sử).');
  } catch (e) { log('Xoá cuộc lỗi: ' + (e.message || e)); }
}

/** 1 lần tạo ảnh: chat mới -> chọn model -> đính kèm ảnh -> prompt -> gửi -> chờ ảnh -> tải về. */
async function generateOnce({ prompt, images, downloadDir, model }, log) {
  fs.mkdirSync(downloadDir, { recursive: true });
  await ensureGeminiReady(log, false);
  // Vào TRÒ CHUYỆN TẠM THỜI để KHÔNG lưu lịch sử; không thấy thì chat thường rồi TỰ XOÁ sau khi tạo.
  let inTemp = false;
  try {
    const temp = await firstVisible(page, SEL.tempChat, 4000);
    if (temp) {
      await temp.click();
      await page.waitForTimeout(1200);
      inTemp = true;
      log('Đã vào Trò chuyện tạm thời (không lưu lịch sử).');
    } else {
      log('Không thấy nút Trò chuyện tạm thời — dùng chat thường rồi tự xoá sau khi tạo.');
      try {
        const labels = await page.locator('button, [role="button"]').evaluateAll((els) =>
          Array.from(new Set(els.filter((e) => e.getBoundingClientRect().width > 0)
            .map((e) => (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean))));
          fs.writeFileSync(path.join(downloadDir, 'gemini-buttons.txt'), labels.join('\n'));
      } catch {}
      const nc = await firstVisible(page, SEL.newChat, 3000); if (nc) await nc.click();
    }
  } catch {}
  await selectModel(model, log); // chọn model theo dropdown trong app (vd "3.1 Pro")

  const imagePaths = writeTempImages(images);
  try {
    await withRetry('Đính kèm ảnh', async () => {
      await attachImages(imagePaths, log);
      await page.waitForTimeout(2500); // chờ ảnh upload xong
    }, log);

    await withRetry('Nhập prompt', async () => {
      const box = await firstVisible(page, SEL.promptInput, 8000);
      if (!box) throw new Error('Không thấy ô soạn câu lệnh.');
      await box.scrollIntoViewIfNeeded().catch(() => {});
      await box.focus().catch(() => {});
      await box.click({ force: true, timeout: 5000 }).catch(() => {});
      await page.keyboard.insertText(prompt);
      await page.waitForTimeout(300);
      let txt = ((await box.textContent().catch(() => '')) || '').trim();
      if (txt.length < 5) {
        await box.pressSequentially(prompt, { delay: 0 }).catch(() => {});
        await page.waitForTimeout(300);
        txt = ((await box.textContent().catch(() => '')) || '').trim();
      }
      if (txt.length < 5) throw new Error('Prompt chưa vào được ô soạn.');
      log(`Đã nhập prompt (${txt.length} ký tự).`);
    }, log);

    // Lưu src các ảnh LỚN hiện có (gồm thumbnail ảnh đính kèm) để phát hiện ảnh kết quả MỚI.
    const beforeSrcs = await page.evaluate(() =>
      [...document.querySelectorAll('img')]
        .filter((i) => { const r = i.getBoundingClientRect(); return r.width > 150 && r.height > 150; })
        .map((i) => i.currentSrc || i.src)
    ).catch(() => []);

    await withRetry('Gửi', async () => {
      const send = await firstVisible(page, SEL.sendBtn, 15000);
      if (send) { await send.click(); log('Đã bấm nút gửi.'); }
      else { await page.keyboard.press('Enter'); log('Đã gửi bằng Enter.'); }
    }, log);

    log('Đang chờ Gemini tạo ảnh…');
    // Chờ tới khi có ảnh LỚN src MỚI xuất hiện (khác mọi src trước khi gửi).
    const appeared = await page.waitForFunction(
      (before) => {
        const set = new Set(before);
        const img = [...document.querySelectorAll('img')].some((i) => {
          const r = i.getBoundingClientRect();
          const s = i.currentSrc || i.src;
          return r.width > 220 && r.height > 220 && s && !set.has(s);
        });
        if (img) return 'image';
        // Câu trả lời cuối của Gemini báo hết lượt / chạm giới hạn tạo ảnh
        const rs = document.querySelectorAll('model-response, message-content');
        const t = rs.length ? (rs[rs.length - 1].innerText || '').trim() : '';
        if (t && /(limit|quota|giới hạn|hết lượt|đạt mức|try again (later|tomorrow)|thử lại sau)/i.test(t)) return 'limit:' + t.slice(0, 300);
        return false;
      },
      beforeSrcs,
      { timeout: RESULT_TIMEOUT_MS, polling: 2000 }
    ).then((h) => h.jsonValue()).catch(() => null);
    if (typeof appeared === 'string' && appeared.startsWith('limit:')) {
      const e = new Error(`Gemini báo hết lượt tạo ảnh: ${appeared.slice(6).replace(/\s+/g, ' ')}`);
      e.code = 'GEMINI_LIMIT';
      throw e;
    }
    if (!appeared) throw new Error('Hết thời gian chờ ảnh kết quả từ Gemini.');
    await page.waitForTimeout(4000); // chờ Gemini hoàn tất (ảnh loading -> ảnh cuối)

    // Tìm LẠI phần tử ảnh kết quả TƯƠI (tránh tham chiếu cũ bị thay/detach).
    const freshHandle = await page.evaluateHandle((before) => {
      const set = new Set(before);
      let best = null, bestArea = 0;
      for (const i of document.querySelectorAll('img')) {
        const r = i.getBoundingClientRect();
        const s = i.currentSrc || i.src;
        const area = r.width * r.height;
        if (r.width > 200 && r.height > 200 && s && !set.has(s) && area > bestArea) { bestArea = area; best = i; } // ảnh mới LỚN NHẤT = kết quả
      }
      return best;
    }, beforeSrcs);
    const imgEl = freshHandle.asElement();
    if (!imgEl) throw new Error('Không tìm lại được ảnh kết quả.');
    const info = await imgEl.evaluate((e) => ({ tag: e.tagName, w: Math.round(e.getBoundingClientRect().width), h: Math.round(e.getBoundingClientRect().height), src: (e.currentSrc || e.src || '').slice(0, 90) })).catch(() => null);
    log('Ảnh phát hiện: ' + JSON.stringify(info));

    const outPath = await withRetry('Tải ảnh', async () => {
      const out = path.join(downloadDir, `gemini-${Date.now()}.png`);

      // 1) FETCH thẳng blob src (ảnh hiển thị là blob same-origin -> lấy được full data, không CORS).
      const src = await imgEl.evaluate((e) => e.currentSrc || e.src).catch(() => '');
      if (src) {
        try {
          const dataUrl = await page.evaluate(async (u) => {
            const r = await fetch(u); if (!r.ok) return null;
            const b = await r.blob();
            return await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });
          }, src);
          const b64 = dataUrl ? String(dataUrl).split(',')[1] : '';
          if (b64) { fs.writeFileSync(out, Buffer.from(b64, 'base64')); log('Đã tải ảnh qua src (blob).'); return out; }
        } catch (e) { log('fetch src lỗi: ' + (e.message || e)); }
      }

      // 2) HOVER ảnh kết quả -> bấm "Tải hình ảnh có kích thước đầy đủ xuống" (toolbar hover của ảnh inline).
      try {
        const DL_SEL = ['[aria-label*="kích thước đầy đủ" i]', '[aria-label*="full size" i]', '[aria-label*="full-size" i]'];
        await imgEl.scrollIntoViewIfNeeded().catch(() => {});
        await imgEl.hover().catch(() => {});
        await page.waitForTimeout(900);
        let dlBtn = await firstVisible(page, DL_SEL, 4000);
        if (!dlBtn) {
          // chưa thấy -> thử mở khung xem lớn rồi tìm lại
          await imgEl.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(1500);
          dlBtn = await firstVisible(page, DL_SEL, 4000);
        }
        if (dlBtn) {
          const waitDl = page.waitForEvent('download', { timeout: 30000 });
          // click thường; nếu bị lớp nền (backdrop) chặn -> dispatch event để bỏ qua.
          try { await dlBtn.click({ timeout: 5000 }); }
          catch { await dlBtn.dispatchEvent('click'); }
          const dl = await waitDl.catch(() => null);
          if (dl) {
            await dl.saveAs(out);
            await page.keyboard.press('Escape').catch(() => {});
            log('Đã tải ảnh qua nút Tải xuống (full-size).');
            return out;
          }
          log('Đã bấm nút tải nhưng không có download event — thử cách khác.');
          await page.keyboard.press('Escape').catch(() => {});
        }
        // Không thấy nút -> ghi danh sách nút ra file để dò.
        try {
          const labels = await page.locator('button, [role="button"]').evaluateAll((els) =>
            Array.from(new Set(els.filter((e) => e.getBoundingClientRect().width > 0)
              .map((e) => (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean))));
          fs.writeFileSync(path.join(downloadDir, 'gemini-buttons.txt'), labels.join('\n'));
          log('Không thấy nút tải — đã ghi gemini-buttons.txt');
        } catch {}
        await page.keyboard.press('Escape').catch(() => {});
      } catch (e) { log('Tải nút lỗi: ' + (e.message || e)); await page.keyboard.press('Escape').catch(() => {}); }

      // 3) cuối cùng: chụp ĐÚNG KHUNG ảnh (clip theo bbox).
      const box = await imgEl.boundingBox();
      if (box) { await page.screenshot({ path: out, clip: box }); log('Đã tải ảnh qua chụp vùng ảnh (clip).'); return out; }
      await imgEl.screenshot({ path: out });
      log('Đã tải ảnh qua chụp phần tử (dự phòng).');
      return out;
    }, log);

    const buf = fs.readFileSync(outPath);
    log(`Xong: ${path.basename(outPath)} (${Math.round(buf.length / 1024)} KB)`);
    // Đã có ảnh rồi -> nếu là chat thường thì xoá để không lưu lịch sử (temp chat thì khỏi).
    if (!inTemp) { try { await deleteCurrentChat(log); } catch {} }
    return { base64: buf.toString('base64'), mimeType: 'image/png', path: outPath };
  } catch (e) {
    try {
      const shot = path.join(downloadDir, `gemini-debug-${Date.now()}.png`);
      await page.screenshot({ path: shot, fullPage: true });
      log(`📸 Lỗi "${e.message || e}" — đã lưu ảnh chụp: ${shot}`);
    } catch {}
    throw e;
  } finally {
    for (const p of imagePaths) { try { fs.unlinkSync(p); } catch {} }
  }
}

/** Đọc danh sách model trong menu đổi model của Gemini -> trả mảng tên (cho dropdown app). */
async function readModels(log) {
  try {
    const sw = await firstVisible(page, SEL.modelSwitcher, 5000);
    if (!sw) { log('Không thấy nút đổi model để đọc danh sách.'); return []; }
    await sw.click();
    await page.waitForTimeout(700);
    let items = await page.locator('[role="menuitemradio"]').allTextContents().catch(() => []);
    if (!items.length) items = await page.locator('[role="menuitem"], [role="option"]').allTextContents().catch(() => []);
    await page.keyboard.press('Escape').catch(() => {});
    const seen = new Set();
    const models = items.map((t) => t.replace(/\s+/g, ' ').trim()).filter((t) => t && !seen.has(t) && seen.add(t));
    log(`Model khả dụng: ${models.join(' | ') || '(trống)'}`);
    return models;
  } catch (e) { log(`Bỏ qua đọc model: ${e.message || e}`); return []; }
}

/**
 * Gọi khi chọn provider: đảm bảo đã đăng nhập (hiện cửa sổ nếu cần, đóng sau khi xác nhận),
 * rồi ĐỌC DANH SÁCH MODEL từ tài khoản -> trả về cho app hiển thị trong dropdown.
 */
function prepare(payload, log = noop) {
  cancelCloseTimer();
  const run = queue.then(async () => {
    cancelCloseTimer();
    // LUÔN mở cửa sổ (kể cả đã login) để user đăng nhập / ĐỔI TÀI KHOẢN; đóng context cũ trước.
    await close();
    await ensureContext(payload.profileDir, log, true); // hiện cửa sổ
    await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    log('Cửa sổ đã mở — đăng nhập hoặc ĐỔI TÀI KHOẢN nếu muốn. Sẽ tự đóng sau khi xác nhận.');

    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    let confirmedSince = 0;
    while (Date.now() < deadline) {
      if (await isLoggedIn()) {
        if (!confirmedSince) { confirmedSince = Date.now(); log('Đã đăng nhập — chờ vài giây phòng khi bạn muốn đổi tài khoản…'); }
        if (Date.now() - confirmedSince >= LOGIN_GRACE_MS) break; // ổn định -> đóng
      } else {
        confirmedSince = 0; // đang đăng nhập/đổi tài khoản -> chờ tiếp
      }
      await page.waitForTimeout(1500);
    }

    const email = confirmedSince ? await accountEmail() : '';
    const expires = confirmedSince ? await sessionExpires() : '';
    if (confirmedSince) { log('✅ Xác nhận đăng nhập Gemini — đóng cửa sổ, từ giờ chạy NGẦM.'); await close(); }
    else log('Hết thời gian chờ đăng nhập — giữ cửa sổ mở để bạn tiếp tục.');
    return { loggedIn: !!confirmedSince, email, expires };
  });
  queue = run.catch(() => []);
  return run;
}

/** Hạn phiên đăng nhập Google (hạn cookie đăng nhập __Secure-1PSID / SID) -> ISO, '' nếu không đọc được. */
async function sessionExpires() {
  try {
    const cs = await context.cookies('https://gemini.google.com');
    const c = cs.find((x) => x.name === '__Secure-1PSID') || cs.find((x) => x.name === 'SID');
    return c && c.expires > 0 ? new Date(c.expires * 1000).toISOString() : '';
  } catch { return ''; }
}

/**
 * Hạn mức Gemini: đọc trang gemini.google.com/usage ("Hạn mức sử dụng" trong menu Cài đặt của Gemini).
 * Trang hiện: gói (PRO…), "Mức sử dụng hiện tại" (Đã sử dụng X% · Đặt lại lúc …) và "Hạn mức hằng tuần".
 * Đọc theo chữ hiển thị (tiếng Việt / tiếng Anh); không đọc được thì trả null.
 */
async function readUsage(log = noop) {
  try {
    await page.goto(GEMINI_URL.replace(/\/app.*$/, '/usage'), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => /(Đã sử dụng|used)\s*\d+\s*%|\d+\s*%\s*used/i.test((document.querySelector('main') || document.body).innerText), null, { timeout: 25000, polling: 1000 });
    const u = await page.evaluate(() => {
      const lines = (document.querySelector('main') || document.body).innerText.split('\n').map((x) => x.trim()).filter(Boolean);
      const used = [], reset = [];
      for (const l of lines) {
        const m = /(?:Đã sử dụng|used)\s*(\d+)\s*%|(\d+)\s*%\s*used/i.exec(l);
        if (m) used.push(Number(m[1] ?? m[2]));
        if (/^(Đặt lại|Resets?)\b/i.test(l)) reset.push(l.replace(/^(Đặt lại|Resets?)\s*(lúc|vào|at|on|in)?\s*/i, ''));
      }
      const plan = lines.find((l) => /^(PRO|ULTRA|PLUS|FREE|MIỄN PHÍ)$/i.test(l)) || '';
      return { plan, used, reset };
    });
    if (!u.used.length) return null;
    return {
      plan: u.plan,
      current: { used: u.used[0], reset: u.reset[0] || '' },
      week: u.used.length > 1 ? { used: u.used[1], reset: u.reset[1] || '' } : null,
      at: new Date().toISOString(),
    };
  } catch (e) {
    log(`⚠️ Chưa đọc được hạn mức Gemini: ${e.message || e}`);
    return null;
  }
}

/** Email tài khoản Google đang đăng nhập (nút avatar: aria-label "Google Account: Tên (email)"). */
async function accountEmail() {
  return page.evaluate(() => {
    for (const el of document.querySelectorAll('[aria-label]')) {
      const m = /([\w.+-]+@[\w-]+(\.[\w-]+)+)/.exec(el.getAttribute('aria-label') || '');
      if (m) return m[1];
    }
    return '';
  }).catch(() => '');
}

/**
 * Việc chỉ cần CHỮ (bước phân tích): trò chuyện tạm thời, đính ảnh, gõ prompt (gộp 1 dòng — xuống dòng ở Gemini
 * có thể bị hiểu là gửi), chờ câu trả lời xong (hết nút Dừng + chữ đứng yên) -> { reply, blocks }.
 */
async function askOnce({ prompt, images = [], downloadDir }, log) {
  fs.mkdirSync(downloadDir, { recursive: true });
  await ensureGeminiReady(log, false);
  let inTemp = false;
  try {
    const temp = await firstVisible(page, SEL.tempChat, 4000);
    if (temp) { await temp.click(); await page.waitForTimeout(1200); inTemp = true; }
    else { const nc = await firstVisible(page, SEL.newChat, 3000); if (nc) await nc.click(); }
  } catch {}
  const imagePaths = writeTempImages(images);
  const text = String(prompt).replace(/\s*\n\s*/g, ' ');
  try {
    if (imagePaths.length) await withRetry('Đính kèm ảnh', async () => { await attachImages(imagePaths, log); await page.waitForTimeout(2500); }, log);
    await withRetry('Nhập prompt', async () => {
      const box = await firstVisible(page, SEL.promptInput, 8000);
      if (!box) throw new Error('Không thấy ô soạn câu lệnh.');
      await box.click({ force: true, timeout: 5000 }).catch(() => {});
      await page.keyboard.insertText(text);
      await page.waitForTimeout(400);
      if (((await box.textContent().catch(() => '')) || '').trim().length < 20) throw new Error('Prompt chưa vào được ô soạn.');
    }, log);
    const before = await page.locator('model-response').count().catch(() => 0);
    await withRetry('Gửi', async () => {
      const send = await firstVisible(page, SEL.sendBtn, 15000);
      if (send) await send.click(); else await page.keyboard.press('Enter');
    }, log);
    log('Gemini đang phân tích…');
    const t0 = Date.now();
    let last = '', still = 0;
    while (Date.now() - t0 < 20 * 60000) {
      await page.waitForTimeout(3000);
      const st = await page.evaluate((n) => {
        const rs = document.querySelectorAll('model-response');
        const r = rs.length > n ? rs[rs.length - 1] : null;
        const busy = [...document.querySelectorAll('button')].some((b) => b.getBoundingClientRect().width && /stop|dừng/i.test(b.getAttribute('aria-label') || ''));
        return { text: r ? (r.innerText || '') : '', blocks: r ? [...r.querySelectorAll('pre, code')].map((c) => c.textContent || '') : [], busy };
      }, before).catch(() => ({ text: '', blocks: [], busy: true }));
      if (st.text && !st.text.includes('{') && st.text.length < 600 && /(limit|quota|giới hạn|hết lượt|đạt mức|try again (later|tomorrow)|thử lại sau)/i.test(st.text)) {
        throw Object.assign(new Error(`Gemini báo hết lượt: ${st.text.replace(/\s+/g, ' ').slice(0, 200)}`), { code: 'GEMINI_LIMIT' });
      }
      if (st.text && !st.busy && st.text === last) { if (++still >= 2) return { reply: st.text, blocks: st.blocks }; } else still = 0;
      last = st.text;
    }
    throw new Error('Hết thời gian chờ Gemini phân tích.');
  } finally {
    for (const p of imagePaths) { try { fs.unlinkSync(p); } catch {} }
    if (!inTemp) { try { await deleteCurrentChat(log); } catch {} }
  }
}
function ask(payload, log = noop) {
  cancelCloseTimer();
  const run = queue.then(async () => {
    cancelCloseTimer();
    try { await ensureContext(payload.profileDir, log, false); return await askOnce(payload, log); }
    finally { scheduleCloseTimer(log); }
  });
  queue = run.catch(() => {});
  return run;
}

/**
 * Đọc danh sách chế độ/model trong menu đổi chế độ của Gemini -> [{ value, label }].
 * 12/2026: "Tự động", "Trợ giúp hằng ngày / 4 Hydrogen", "Phân tích sâu hơn / 4 Neon", "Lập trình… / 4 Carbon".
 * value = tên model (dòng có số, vd "4 Neon") để selectModel tìm theo chữ; không có thì lấy dòng đầu.
 */
function listModels(payload, log = noop) {
  cancelCloseTimer();
  const run = queue.then(async () => {
    cancelCloseTimer();
    try {
      await ensureContext(payload.profileDir, log, false);
      await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      const sw = await firstVisible(page, SEL.modelSwitcher, 20000);
      if (!sw) throw new Error('Không thấy nút đổi chế độ Gemini (chưa đăng nhập?)');
      await sw.click();
      await page.waitForTimeout(900);
      const rows = await page.evaluate(() => [...document.querySelectorAll('[role="menuitemradio"],[role="menuitem"],[role="option"]')]
        .filter((e) => e.getBoundingClientRect().width)
        .map((e) => (e.innerText || '').split('\n').map((x) => x.trim()).filter((x) => x && !/^(Mới|New)$/i.test(x))));
      await page.keyboard.press('Escape').catch(() => {});
      return rows.filter((l) => l.length).map((l) => {
        const code = l.slice(1).find((x) => /\d/.test(x) && x.length <= 20);
        return code ? { value: code, label: `${l[0]} · ${code}` } : { value: l[0], label: l.join(' — ') };
      });
    } finally { scheduleCloseTimer(log); }
  });
  queue = run.catch(() => {});
  return run;
}

/** Kiểm tra ngầm: đã đăng nhập Gemini chưa + email. Chạy trong hàng đợi chung. */
function checkLogin(payload, log = noop) {
  cancelCloseTimer();
  const run = queue.then(async () => {
    cancelCloseTimer();
    try {
      await ensureContext(payload.profileDir, log, false);
      await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      let ok = false;
      for (const end = Date.now() + 20000; Date.now() < end && !ok;) { ok = await isLoggedIn(); if (!ok) await page.waitForTimeout(1500); }
      if (!ok) ok = await retryWindowed(log); // chế độ ẩn bị chặn -> thử cửa sổ ngoài màn hình
      if (!ok) return { loggedIn: false, email: '', expires: '' };
      const email = await accountEmail(), expires = await sessionExpires();
      return { loggedIn: true, email, expires, usage: await readUsage(log) };
    } finally { scheduleCloseTimer(log); }
  });
  queue = run.catch(() => {});
  return run;
}

/** API chính: tạo 1 ảnh NGẦM (xếp hàng đợi -> chạy tuần tự). Xong hết -> tự đóng cửa sổ. */
function generate(payload, log = noop) {
  cancelCloseTimer();
  const run = queue.then(async () => {
    cancelCloseTimer();
    try {
      await ensureContext(payload.profileDir, log, false);
      return await generateOnce({ prompt: payload.prompt, images: payload.images, downloadDir: payload.downloadDir, model: payload.model }, log);
    } finally {
      scheduleCloseTimer(log); // hết việc -> hẹn đóng; có việc mới sẽ huỷ hẹn
    }
  });
  queue = run.catch(() => {});
  return run;
}

async function close() {
  try { await context?.close(); } catch {}
  context = null; page = null;
}

module.exports = { generate, ask, prepare, checkLogin, listModels, close };
