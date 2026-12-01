// main.cjs — Comfort Redesign: design -> skill 'comfort-redesign' trong ChatGPT Work -> 5 mockup Comfort Colors 1:1.
// Chạy qua ChatGPT web (tài khoản ChatGPT, automation Playwright) — không dùng API.
// Prompt đầy đủ nằm trong skill (chatgpt-skill/comfort-redesign/SKILL.md), app chỉ gửi tham số.
const { app, BrowserWindow, ipcMain, shell, nativeImage, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
// Cố định thư mục dữ liệu (đăng nhập ChatGPT, cài đặt) — bản .exe mặc định đổi theo productName
// "Comfort Redesign" làm mất phiên đăng nhập + cài đặt đã có khi chạy dev.
app.setPath('userData', path.join(app.getPath('appData'), 'comfort-redesign'));
// 3 model tạo ảnh (ChatGPT Work / Gemini web / Muse web), mỗi model NHIỀU tài khoản: accounts.cjs giữ danh sách,
// mỗi tài khoản 1 profile Chrome + 1 bản runner riêng; hết lượt -> tự chuyển tài khoản kế tiếp (withAccount).
const A = require('./accounts.cjs');
const MUSE_MAX_FILES = 4; // Muse nhận tối đa 4 ảnh / tin nhắn
const claude = require('./claude-agent.cjs'); // agent Claude: bước Phân tích & research của job Scale
const P = require('./prompts.cjs');

let win = null;

// ------------------------------- Cài đặt ------------------------------------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const defaults = () => ({ outDir: path.join(app.getPath('downloads'), 'Comfort Redesign'), skillName: 'comfort-redesign', parallel: 4, engine: 'chatgpt' });
function getSettings() {
  try { return { ...defaults(), ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; }
  catch { return defaults(); }
}
function setSettings(s) {
  const next = { ...getSettings(), ...s };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2));
  return next;
}

// ------------------------------- Job ----------------------------------------
// Nhiều job chạy song song (mỗi job 1 tab Chrome); quá số song song thì xếp hàng.
const jobs = [];
let seq = 0;
const maxParallel = () => Math.min(5, Math.max(1, Number(getSettings().parallel) || 4));
const runningCount = () => jobs.filter((j) => j.running).length;

const send = (ch, data) => { try { win?.webContents.send(ch, data); } catch {} };
// Log chi tiết chỉ ghi ra file (không hiện trên app — nhân viên không cần biết app chạy thế nào).
// File: %APPDATA%\comfort-redesignpp.log (quá 2MB thì làm mới khi mở app).
const logFile = () => path.join(app.getPath('userData'), 'app.log');
const log = (msg) => {
  console.log('[chatgpt]', msg);
  try { fs.appendFileSync(logFile(), `${new Date().toLocaleString('vi-VN')}  ${msg}
`); } catch {}
  send('log', String(msg)); // renderer chỉ dùng để biết trạng thái đăng nhập, không hiển thị
};
const jlog = (job) => (msg) => log(`[#${job.id}] ${msg}`);

function snap(job) {
  const { design, regenChain, ...rest } = job;
  return {
    ...rest,
    designUrl: pathToFileURL(job.designFile).href,
    refUrls: (job.refFiles || []).filter((f) => fs.existsSync(f)).map((f) => pathToFileURL(f).href),
    options: job.options.map((o) => ({ ...o, url: o.file ? `${pathToFileURL(o.file).href}?t=${o.t}` : null })),
  };
}
const update = () => send('jobs:update', jobs.map(snap));
const findJob = (id) => jobs.find((j) => j.id === id);

/** Đổi bước của job (queue → send → work → download) + mốc giờ để app hiện đồng hồ. */
function setStep(job, step) {
  job.step = step; job.stepAt = new Date().toISOString();
  update();
}

function jobCode(prefix = 'CR') {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${prefix}-${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${Math.random().toString(16).slice(2, 6).toUpperCase()}`;
}

/**
 * Nạp lại job cũ từ dữ liệu app (jobs/*.json) khi mở app — như Design Template, hàng đợi không mất khi tắt app.
 * Job đang chạy/chờ lúc tắt app -> báo lỗi, có nút Lấy kết quả (nếu đã có hội thoại) hoặc Thử lại.
 */
function loadHistory() {
  fs.mkdirSync(jobsStore(), { recursive: true });
  // Bản cũ để job.json trong thư mục job -> chuyển sang dữ liệu app rồi xoá khỏi thư mục job.
  try {
    const root = getSettings().outDir;
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      const old = path.join(root, d.name, 'job.json');
      if (!d.isDirectory() || !fs.existsSync(old)) continue;
      if (!fs.existsSync(jobMetaFile(path.join(root, d.name)))) fs.copyFileSync(old, jobMetaFile(path.join(root, d.name)));
      fs.unlinkSync(old);
    }
  } catch {}
  for (const f of fs.readdirSync(jobsStore()).filter((x) => x.endsWith('.json'))) {
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(jobsStore(), f), 'utf8')); } catch { continue; }
    if (meta.hidden || !meta.designFile || !Array.isArray(meta.options) || !fs.existsSync(meta.dir || '')) continue;
    const dir = meta.dir;
    const job = {
      ...meta, id: ++seq, dir, design: null, running: false,
      code: meta.code || `CR-${path.basename(dir).slice(0, 6)}`,
      createdAt: meta.createdAt || fs.statSync(dir).mtime.toISOString(),
    };
    if (job.stage === 'running' || job.stage === 'queued') {
      job.stage = 'error';
      job.error = job.convUrl ? 'App đã tắt khi job đang chạy — bấm "Lấy kết quả" để tải ảnh từ ChatGPT.' : 'App đã tắt trước khi gửi — bấm "Thử lại".';
      job.options.forEach((o) => { if (o.status !== 'done') { o.status = 'error'; o.error = null; } });
    }
    job.options.forEach((o) => { if (o.file && !fs.existsSync(o.file)) { o.file = null; o.status = 'error'; } });
    // App tắt giữa lúc tạo lại -> bỏ trạng thái tạo lại, giữ ảnh cũ.
    job.options.forEach((o) => { if (o.regen) { o.regen = null; if (o.status === 'run') o.status = o.file ? 'done' : 'error'; } });
    jobs.push(job);
  }
  jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Khởi chạy các job đang xếp hàng khi còn chỗ. */
function pump() {
  for (const job of jobs) {
    if (runningCount() >= maxParallel()) break;
    if (job.stage === 'queued' && !job.running) runAll(job);
  }
  update();
}

const slug = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
  .replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40) || 'design';

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// Tài khoản tạo ảnh ĐANG CHỌN (⚙ / nút ChatGPT|Gemini). Mỗi lần chạy (job mới, Thử lại, Tạo lại) lấy giá trị
// lúc đó -> lỗi ở tài khoản này thì đổi sang tài khoản kia rồi chạy lại là chạy đúng tài khoản mới.
// 'chatgpt' | 'gemini' | 'muse' — Gemini & Muse: mỗi mẫu 1 lượt tạo ảnh (runImages); ChatGPT: 1 việc Work ra cả bộ.
const normEngine = (e) => (e === 'gemini' || e === 'muse' ? e : 'chatgpt');
const ENGINE_NAME = { chatgpt: 'ChatGPT', gemini: 'Gemini', muse: 'Muse' };
const curEngine = () => normEngine(getSettings().engine);
// Thư mục tạm chung (ảnh design tạm của bước phân tích, ảnh tải về). Profile Chrome từng tài khoản: A.paths().
const runnerPaths = () => ({ downloadDir: path.join(app.getPath('temp'), 'comfort-redesign') });
A.init({ getSettings, setSettings, userData: app.getPath('userData'), temp: app.getPath('temp') });
let watchOn = false; // "Xem Chrome" (ChatGPT) — áp cho cả tài khoản mở sau
A.setOnCreate((engine, m) => { if (engine === 'chatgpt' && watchOn) Promise.resolve(m.setWatch(true, log)).catch(() => {}); });

// ------------------------------- Xoay vòng tài khoản ----------------------------------
const CHATGPT_LIMIT_RE = /(usage limit|reached (your|the)[^.\n]{0,40}limit|hit (your|the)[^.\n]{0,40}limit|limit reached|limit resets|you'?ve reached|out of (credits|messages)|try again (after|at|in \d))/i;
/**
 * Tài khoản ChatGPT đã hết lượt? Dựa vào mức dùng trang ChatGPT tự tải (/backend-api/wham/usage) của tài khoản đó,
 * hoặc chữ báo hết lượt trong lỗi. -> { until } (giờ reset, '' = chưa biết) | null.
 */
function chatgptLimit(acc, msg = '') {
  const u = A.runner('chatgpt', acc.id).usageSnapshot?.();
  const full = (w) => w && w.used >= 100;
  if (u && (u.limitReached || u.allowed === false || full(u.five_hour) || full(u.week))) {
    const resets = [u.five_hour, u.week].filter((w) => full(w) && w.resetsAt).map((w) => w.resetsAt).sort();
    const until = resets.pop() || '';
    // Số cũ: giờ reset đã qua, hoặc không có giờ reset mà số đã cũ hơn 30 phút -> không tính.
    if (until ? Date.parse(until) > Date.now() : Date.now() - Date.parse(u.at) < 30 * 60000) return { until };
  }
  return CHATGPT_LIMIT_RE.test(msg) ? { until: '' } : null;
}
/** Lỗi do TÀI KHOẢN (hết lượt / mất đăng nhập) -> chuyển tài khoản; lỗi khác -> null (báo lỗi như cũ). */
function accountProblem(engine, acc, e) {
  const msg = e?.message || String(e || '');
  if ((engine === 'gemini' && e?.code === 'GEMINI_LIMIT') || (engine === 'muse' && e?.code === 'MUSE_LIMIT')) return { limit: true, until: '' };
  if (engine === 'chatgpt') { const l = chatgptLimit(acc, msg); if (l) return { limit: true, until: l.until }; }
  if (/chưa đăng nhập|phiên đã hết hạn/i.test(msg)) return { login: true };
  return null;
}
// Chạy bằng tài khoản xoay vòng (lõi ở accounts.cjs). ChatGPT: trước khi gửi xem mức dùng + bảo đảm có skill.
const withAccount = (engine, logf, fn, isCancelled = () => false) => A.withAccount(engine, logf, fn, {
  classify: accountProblem, isCancelled, onChange: () => setupChanged(),
  before: engine === 'chatgpt' ? async (acc) => { const l = chatgptLimit(acc); if (l) return { limit: true, until: l.until, msg: 'Mức dùng ChatGPT đã hết' }; await ensureSkill(acc); return null; } : null,
});

// Tỉ lệ ảnh mockup: '1:1' (vuông) | '4:5' (dọc). Chọn ở form tạo job + chọn lại riêng từng ảnh khi Tạo lại.
const RATIOS = { '1:1': 1, '4:5': 4 / 5 };
const normRatio = (r) => (RATIOS[r] ? r : '1:1');
/** Ép ảnh về đúng tỉ lệ (cắt giữa) + lưu PNG. Ảnh không đọc được (webp…) thì giữ nguyên. */
function saveRatio(srcPath, outPath, ratio, log) {
  const img = nativeImage.createFromPath(srcPath);
  if (img.isEmpty()) { fs.copyFileSync(srcPath, outPath); return; }
  const { width: w, height: h } = img.getSize();
  const k = RATIOS[normRatio(ratio)];
  let out = img;
  if (Math.abs(w / h - k) / k > 0.01) {
    const cw = w / h > k ? Math.round(h * k) : w, ch = w / h > k ? h : Math.round(w / k);
    out = img.crop({ x: Math.floor((w - cw) / 2), y: Math.floor((h - ch) / 2), width: cw, height: ch });
    log(`Ảnh ${w}×${h} -> cắt giữa thành ${cw}×${ch} (${normRatio(ratio)}).`);
  }
  fs.writeFileSync(outPath, out.toPNG());
}

/** Lưu ảnh tải về thành option-N-<tên>.png (không ghi đè bản cũ), ép đúng tỉ lệ (mặc định tỉ lệ của job). */
// Tên file: có mã design -> "<mã>-<số thứ tự>.png" (tạo lại: "<mã>-<số>_v2.png", file cũ giữ nguyên);
// job cũ chưa có mã -> như trước "option-N-<tên hướng>.png".
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/\s+/g, ' ').replace(/^[ .-]+|[ .-]+$/g, '').slice(0, 60);
function saveOption(job, i, src, ratio = job.ratio, engine = 'chatgpt', acc = engine === 'chatgpt' ? (job.chatAccount || 'main') : 'main') {
  const o = job.options[i];
  const code = safeName(job.designCode);
  let n = 1, out;
  do {
    out = path.join(job.dir, code ? `${code}-${i + 1}${n > 1 ? `_v${n}` : ''}.png` : `option-${i + 1}-${slug(o.name)}${n > 1 ? `-${n}` : ''}.png`);
    n++;
  } while (fs.existsSync(out));
  saveRatio(src, out, ratio, jlog(job));
  try { fs.unlinkSync(src); } catch {}
  o.ratio = normRatio(ratio);
  o.engine = engine; o.acc = acc; // đếm mức dùng theo model + tài khoản (⚙ Tài khoản & mức dùng)
  o.file = out; o.t = Date.now(); o.status = 'done'; o.error = null;
}

/** Lấy tên / màu áo / tóm tắt từ trả lời của skill ("N. Tên — Màu — Tóm tắt"). */
function applyInfo(o, m) {
  if (!m || m.failed) return;
  o.name = m.name; o.shirt_color = m.color || o.shirt_color; o.summary = m.summary;
}

// Thông tin job lưu trong dữ liệu app (%APPDATA%/comfort-redesign/jobs/<tên thư mục job>.json),
// KHÔNG để trong thư mục job — thư mục job chỉ chứa design gốc + mockup.
const jobsStore = () => path.join(app.getPath('userData'), 'jobs');
const jobMetaFile = (dir) => path.join(jobsStore(), `${path.basename(dir)}.json`);
function saveJobFile(job) {
  try {
    const { design, running, cancelled, regenChain, ...meta } = job;
    fs.mkdirSync(jobsStore(), { recursive: true });
    fs.writeFileSync(jobMetaFile(job.dir), JSON.stringify(meta, null, 2));
  } catch {}
}

/**
 * ChatGPT đôi khi vẽ thừa (vẽ lại 1 hướng 2 lần) -> nhiều ảnh hơn số mẫu, lệch thứ tự.
 * Bỏ dần ảnh GIỐNG ảnh liền sau nhất (bản nháp trước của cùng hướng), giữ bản sau, tới khi đủ `n` ảnh.
 */
function pruneExtras(files, n, log) {
  const sig = (f) => {
    const img = nativeImage.createFromPath(f);
    if (img.isEmpty()) return null;
    // So vùng giữa (áo + bản in), bỏ bớt nền: 2 bản của cùng 1 hướng cùng màu áo, cùng bố cục.
    const { width: w, height: h } = img.getSize();
    return img.crop({ x: Math.round(w * 0.1), y: Math.round(h * 0.25), width: Math.round(w * 0.8), height: Math.round(h * 0.6) })
      .resize({ width: 32, height: 24, quality: 'good' }).toBitmap();
  };
  const list = files.map((f) => ({ f, s: sig(f) }));
  const diff = (a, b) => {
    if (!a.s || !b.s || a.s.length !== b.s.length) return Infinity;
    let d = 0;
    for (let k = 0; k < a.s.length; k += 4) d += Math.abs(a.s[k] - b.s[k]) + Math.abs(a.s[k + 1] - b.s[k + 1]) + Math.abs(a.s[k + 2] - b.s[k + 2]);
    return d / (a.s.length / 4);
  };
  while (list.length > n) {
    let best = 0, bestD = Infinity;
    for (let k = 0; k + 1 < list.length; k++) { const d = diff(list[k], list[k + 1]); if (d < bestD) { bestD = d; best = k; } }
    log(`ChatGPT vẽ thừa ảnh — bỏ ảnh ${best + 1} (giống ảnh kế tiếp, lệch ${Math.round(bestD)}).`);
    try { fs.unlinkSync(list[best].f); } catch {}
    list.splice(best, 1);
  }
  return list.map((x) => x.f);
}

/** Gán ảnh + tên hướng vào 5 mẫu (bỏ qua mẫu đã xong và mẫu skill báo FAILED). */
function assignResults(job, r) {
  if (r.url) job.convUrl = r.url;
  const info = P.parseLines(r.reply).slice(-job.options.length);
  job.options.forEach((o, i) => applyInfo(o, info[i]));
  const slots = job.options.map((_, i) => i).filter((i) => !info[i]?.failed);
  if (r.files.length > slots.length) r.files = pruneExtras(r.files, slots.length, jlog(job));
  r.files.forEach((f, k) => {
    const i = slots[k];
    if (i !== undefined && job.options[i].status !== 'done') saveOption(job, i, f, job.ratio);
    else try { fs.unlinkSync(f); } catch {}
  });
  job.options.forEach((o, i) => {
    if (o.status === 'done') return;
    o.status = 'error';
    o.error = info[i]?.failed ? `ChatGPT báo lỗi: ${info[i].summary || 'không tạo được'}` : 'ChatGPT chưa tạo mẫu này — bấm Tạo lại.';
  });
}

/** Móc theo dõi tiến độ + key để huỷ (gửi kèm mỗi việc của runner). */
const hooks = (job) => ({ key: job.id, onStep: (st) => setStep(job, st), onImages: (n) => { job.imgCount = n; update(); } });

/** Chạy việc chính (gửi skill) hoặc collect = chỉ lấy kết quả từ hội thoại đã có. */
/** Báo cáo của Claude: chỉ lưu trong dữ liệu job (jobs/*.json) và hiện ở trang chi tiết — thư mục job chỉ chứa ảnh. */
function saveReport(job, md) {
  if (!md) return;
  job.report = md;
}

/** Tên + màu + mô tả tiếng Việt của mẫu Scale lấy theo brief của Claude (giữ màu ChatGPT báo nếu có). */
// Job Scale = tiến trình riêng 2 chặng: (1) Claude phân tích + research → 5 hướng, dừng ở stage 'review'
// chờ nhân viên chọn hướng; (2) bấm "Tạo ảnh" → ChatGPT vẽ mockup cho các hướng đã chọn (job.picked).
const pickedDesigns = (job) => (job.picked || []).map((k) => job.designs?.[k]).filter(Boolean);
function applyDesigns(job) {
  pickedDesigns(job).forEach((d, i) => {
    const o = job.options[i];
    if (!o) return;
    o.name = d.name || o.name; o.summary = d.summary_vi || o.summary;
    o.ipRisk = d.ip_risk || o.ipRisk || ''; o.ipReason = d.ip_reason || o.ipReason || '';
    o.shirt_color = job.color || d.shirt_color || o.shirt_color; // ChatGPT hay ghi kèm tên SP ("T-shirt 2 mặt Sage") -> lấy màu theo brief
  });
}

async function runAll(job, collect = false) {
  if (!job.design && !collect) {
    const ext = path.extname(job.designFile).slice(1).replace('jpg', 'jpeg');
    job.design = { base64: fs.readFileSync(job.designFile).toString('base64'), mimeType: `image/${ext}` };
  }
  // Ảnh tham khảo (ảnh 2..N nhân viên đính kèm) -> gửi kèm sau design chính.
  const refImgs = collect ? [] : (job.refFiles || []).filter((f) => fs.existsSync(f)).map((f) => ({
    base64: fs.readFileSync(f).toString('base64'), mimeType: `image/${path.extname(f).slice(1).replace('jpg', 'jpeg')}`,
  }));
  if (!collect) job.engine = curEngine(); // "Lấy kết quả" chỉ có ở hội thoại ChatGPT -> giữ nguyên
  job.running = true; job.cancelled = false; job.stage = 'running'; job.error = null; job.imgCount = 0;
  job.step = 'open'; job.stepAt = new Date().toISOString();
  job.options.forEach((o) => { if (o.status !== 'done') { o.status = 'run'; o.error = null; } });
  update();
  const expect = job.options.length;
  const msgArgs = { product: job.product, model: job.model, color: job.color, note: job.note, ratio: normRatio(job.ratio) };
  try {
    // Bước đầu mọi job: Claude phân tích design (làm 1 lần — Thử lại không phân tích lại).
    //  - Scale: + research thị trường -> 5 hướng scale -> DỪNG chờ nhân viên chọn hướng (job:pick).
    //  - Redesign: 5 hướng redesign (giữ art + chữ) -> chạy tiếp luôn sang ChatGPT vẽ 5 mockup.
    if (!collect && !job.designs?.length) {
      const scale = job.mode === 'scale';
      setStep(job, 'analyze');
      const a = await claude.analyze({
        key: job.id, designFile: job.designFile, refFiles: job.refFiles || [], refsText: (names) => P.refsPrompt(names, job.imgNote),
        prompt: scale ? P.scaleAnalysisPrompt(msgArgs) : P.redesignAnalysisPrompt(msgArgs),
        tools: scale ? 'Read,WebSearch,WebFetch' : 'Read',
        workDir: path.join(runnerPaths().downloadDir, `claude-${path.basename(job.dir)}`),
      }, jlog(job));
      if (job.cancelled) throw new Error('Đã huỷ.');
      job.designs = a.designs;
      saveReport(job, a.report);
      if (scale) {
        job.stage = 'review';
        jlog(job)('Phân tích xong — chờ chọn hướng để tạo ảnh.');
        return;
      }
      job.picked = job.designs.map((_, k) => k).slice(0, job.options.length);
      applyDesigns(job);
      saveJobFile(job); update();
      job.step = 'open'; job.stepAt = new Date().toISOString();
    }
    if (!collect && normEngine(job.engine) !== 'chatgpt') { await runImages(job, refImgs, msgArgs, null, '', job.engine); return; }
    // Lấy kết quả: hội thoại nằm ở tài khoản đã gửi -> ghim tài khoản đó. Gửi mới: tài khoản xoay vòng.
    const work = (acc) => { job.chatAccount = acc.id; return A.runner('chatgpt', acc.id).workTask(collect
      ? { ...A.paths('chatgpt', acc), ...hooks(job), url: job.convUrl, collectOnly: true, expect }
      : {
        ...A.paths('chatgpt', acc),
        ...hooks(job),
        skill: getSettings().skillName,
        // Có brief của Claude -> tin nhắn CHỈ gọi @skill, brief nằm trong file comfort-brief.md đính kèm.
        message: job.designs?.length ? '' : P.skillMessage({ ...msgArgs, note: [job.note, job.imgNote && `Images: ${job.imgNote}`].filter(Boolean).join(' · ') }),
        images: job.designs?.length
          ? [job.design, ...refImgs, { fileName: P.BRIEF_FILE, text: P.briefFile({ ...msgArgs, designs: pickedDesigns(job), kind: job.mode === 'scale' ? 'scale' : 'redesign', refCount: refImgs.length, imgNote: job.imgNote }) }]
          : [job.design, ...refImgs],
        expect,
        onUrl: (u) => { job.convUrl = u; saveJobFile(job); update(); },
      }, jlog(job)); };
    let r;
    if (collect) {
      const acc = A.get('chatgpt', job.chatAccount || 'main');
      if (!acc) throw new Error('Tài khoản ChatGPT chứa hội thoại của job đã bị xoá — bấm "Thử lại".');
      r = await work(acc);
    } else {
      jlog(job)('Gửi ChatGPT Work…');
      r = await withAccount('chatgpt', jlog(job), work, () => job.cancelled);
    }
    assignResults(job, r);
    applyDesigns(job);
    job.stage = 'done';
  } catch (e) {
    if (job.cancelled) { job.stage = 'cancelled'; job.error = 'Đã huỷ.'; jlog(job)('Đã huỷ job.'); }
    else { job.stage = 'error'; job.error = e.message || String(e); jlog(job)('❌ ' + job.error); }
    if (e.code === 'CLAUDE_AUTH') { setSettings({ claudeOk: false }); setupChanged(); }
    else if (e.code === 'NO_ACCOUNT') setupChanged();
    else if (collect && /chưa đăng nhập|hết hạn/i.test(job.error || '') && job.chatAccount) { A.patch('chatgpt', job.chatAccount, { ok: false }); setupChanged(); }
    job.options.forEach((o) => { if (o.status === 'run') { o.status = 'error'; o.error = job.cancelled ? 'Đã huỷ.' : 'Không có kết quả.'; } });
  } finally {
    job.running = false; job.cancelled = false; job.step = null;
    saveJobFile(job);
    pump();
  }
}

/**
 * Engine Gemini / Muse: mỗi hướng (đã chọn) = 1 lượt tạo ảnh -> 1 mockup, lần lượt.
 * Mỗi mẫu chạy bằng tài khoản xoay vòng (hết lượt giữa chừng -> mẫu đó làm lại ở tài khoản kế tiếp).
 * Mẫu lỗi không chặn mẫu khác; hết tài khoản thì dừng; hết mẫu nào cũng lỗi mới báo lỗi job.
 */
async function runImages(job, refImgs, msgArgs, only = null, regenNote = '', engine = job.engine) {
  const eng = engine === 'muse' ? 'muse' : 'gemini', name = ENGINE_NAME[eng];
  const designs = pickedDesigns(job);
  const kind = job.mode === 'scale' ? 'scale' : 'redesign';
  const todo = job.options.map((o, i) => i).filter((i) => (only == null ? job.options[i].status !== 'done' : i === only));
  setStep(job, 'work');
  let ok = 0, lastErr = null;
  const used = new Set();
  for (const i of todo) {
    if (job.cancelled) throw new Error('Đã huỷ.');
    const o = job.options[i];
    o.status = 'run'; update();
    try {
      const refs = eng === 'muse' ? refImgs.slice(0, MUSE_MAX_FILES - 1) : refImgs; // Muse: design + 3 ảnh tham khảo đầu
      const prompt = P.geminiPrompt({ ...msgArgs, design: designs[i], kind, refCount: refs.length, imgNote: job.imgNote, regenNote });
      const r = await withAccount(eng, jlog(job), async (acc) => {
        jlog(job)(`${name} · ${A.label(acc)}: tạo mẫu ${i + 1}/${job.options.length}…`);
        const args = { ...A.paths(eng, acc), prompt, images: [job.design, ...refs] };
        const out = await A.runner(eng, acc.id).generate(eng === 'muse' ? { ...args, ratio: msgArgs.ratio } : { ...args, model: getSettings().geminiModel || '' }, jlog(job));
        used.add(acc.id);
        return { ...out, acc: acc.id };
      }, () => job.cancelled);
      saveOption(job, i, r.path, msgArgs.ratio, eng, r.acc);
      ok++; job.imgCount = (job.imgCount || 0) + 1;
    } catch (e) {
      lastErr = e;
      o.status = only != null && o.file ? 'done' : 'error';
      o.error = (only != null ? 'Tạo lại chưa được: ' : '') + (e.message || String(e));
      jlog(job)(`❌ ${name} mẫu ${i + 1}: ${e.message || e}`);
      if (e.code === 'NO_ACCOUNT') throw e; // hết tài khoản dùng được: dừng luôn
    }
    applyDesigns(job); saveJobFile(job); update();
  }
  if (eng === 'gemini') for (const id of used) checkAcc('gemini', id).catch(() => {}); // đọc lại hạn mức ngầm
  if (only == null) {
    if (!ok && lastErr) throw lastErr;
    job.stage = 'done';
  }
}

// ------------------------------- IPC ----------------------------------------
ipcMain.handle('settings:get', () => getSettings());
ipcMain.handle('settings:set', (_e, s) => { const r = setSettings(s); pump(); return r; });
ipcMain.handle('settings:pickDir', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: getSettings().outDir });
  return r.canceled ? null : r.filePaths[0];
});

// ------------------------------- Tài khoản (nhiều tài khoản / model) -----------------------
/** Đăng nhập 1 tài khoản: hiện Chrome của tài khoản đó, đăng nhập xong tự đóng. */
async function loginAcc(engine, id) {
  const acc = A.get(engine, id);
  if (!acc) throw new Error('Không có tài khoản này.');
  const r = await A.runner(engine, id).prepare({ ...A.paths(engine, acc) }, log).catch((e) => ({ loggedIn: false, error: e.message || String(e) }));
  const now = new Date().toISOString();
  if (!r?.loggedIn) {
    A.patch(engine, id, { ok: false, checkedAt: now });
    setupChanged();
    return { ok: false, error: r?.error || '' };
  }
  // Đăng nhập lại (có thể là tài khoản khác) -> bỏ đánh dấu hết lượt cũ.
  A.patch(engine, id, { ok: true, checkedAt: now, limitedUntil: '', limitMsg: '', ...(r.email ? { email: r.email } : {}), ...(r.expires ? { expires: r.expires } : {}) });
  setupChanged();
  if (engine === 'chatgpt') checkAcc('chatgpt', id).catch(() => {}); // email + mức dùng + cài skill (ngầm)
  return { ok: true };
}

/** Kiểm tra ngầm 1 tài khoản: đăng nhập, email, mức dùng (ChatGPT: + skill). Mức dùng hết -> đánh dấu hết lượt. */
async function checkAcc(engine, id) {
  const acc = A.get(engine, id);
  if (!acc) return { ok: false };
  const m = A.runner(engine, id), p = A.paths(engine, acc), now = new Date().toISOString();
  if (engine === 'chatgpt') {
    const r = await m.checkSetup({ ...p, skill: getSettings().skillName }, log);
    A.patch(engine, id, { ok: r.loggedIn, skillOk: r.loggedIn && r.skill, checkedAt: now });
    setupChanged();
    if (!r.loggedIn) return { ok: false };
    if (!r.skill) await autoInstallSkill(A.get(engine, id)).catch(() => {});
    const info = await m.accountInfo({ ...p, key: `acct-${id}` }, log).catch((e) => ({ error: e.message || String(e) }));
    if (info.error) { A.patch(engine, id, { error: info.error }); return { ok: true }; }
    const u = info.usage || null;
    A.patch(engine, id, { email: info.email, error: '', info: { name: info.name, plan: info.plan, structure: info.structure, expires: info.expires }, ...(u ? { usage: u } : {}) });
    const l = chatgptLimit(A.get(engine, id));
    if (l) A.markLimited(engine, id, l.until, 'Mức dùng ChatGPT đã hết');
    else if (u && A.isLimited(A.get(engine, id))) A.clearLimit(engine, id);
  } else {
    const r = await m.checkLogin({ ...p }, log).catch(() => ({ loggedIn: false }));
    A.patch(engine, id, { ok: !!r.loggedIn, checkedAt: now, ...(r.email ? { email: r.email } : {}), ...(r.expires ? { expires: r.expires } : {}), ...(r.usage ? { usage: r.usage } : {}) });
    const u = r.usage;
    if (u && (u.current?.used >= 100 || u.week?.used >= 100)) { if (!A.isLimited(A.get(engine, id))) A.markLimited(engine, id, '', 'Hạn mức Gemini đã dùng hết'); }
    else if (u && A.isLimited(A.get(engine, id))) A.clearLimit(engine, id);
  }
  setupChanged();
  return { ok: !!A.get(engine, id)?.ok };
}

const accEngine = (e) => (A.ENGINES.includes(e) ? e : 'chatgpt');
ipcMain.handle('acc:add', async (_e, engine) => { const a = A.add(accEngine(engine)); setupChanged(); return loginAcc(accEngine(engine), a.id); });
ipcMain.handle('acc:login', (_e, engine, id) => loginAcc(accEngine(engine), id));
ipcMain.handle('acc:check', (_e, engine, id) => checkAcc(accEngine(engine), id).catch((e) => ({ ok: false, error: e.message || String(e) })));
ipcMain.handle('acc:use', (_e, engine, id) => { if (A.get(accEngine(engine), id)) A.setActive(accEngine(engine), id); setupChanged(); return true; });
ipcMain.handle('acc:clearLimit', (_e, engine, id) => { A.clearLimit(accEngine(engine), id); setupChanged(); return true; });
ipcMain.handle('acc:remove', async (_e, engine, id) => {
  const eng = accEngine(engine);
  if (A.list(eng).length <= 1) throw new Error('Phải giữ ít nhất 1 tài khoản.');
  if (eng === 'chatgpt' && jobs.some((j) => j.running && j.chatAccount === id)) throw new Error('Tài khoản đang chạy job — đợi xong rồi xoá.');
  await A.remove(eng, id);
  setupChanged();
  return true;
});
ipcMain.handle('engine:set', (_e, engine) => { setSettings({ engine: normEngine(engine) }); setupChanged(); return getSettings().engine; });

// Tài khoản ChatGPT mà màn Cài đặt ban đầu đăng nhập / kiểm tra: tài khoản đã đăng nhập đầu tiên, không có thì tài khoản đang dùng.
const setupAcc = () => A.list('chatgpt').find((a) => a.ok) || A.get('chatgpt', A.activeId('chatgpt')) || A.list('chatgpt')[0];
ipcMain.handle('chatgpt:login', async () => {
  const acc = A.get('chatgpt', A.activeId('chatgpt')) || A.list('chatgpt')[0];
  const r = await loginAcc('chatgpt', acc.id);
  return { loggedIn: r.ok };
});

// ------------------------------- Cài đặt ban đầu ------------------------------
// 4 bước cho máy nhân viên: Chrome · đăng nhập ChatGPT · cài skill · chọn thư mục lưu.
const crypto = require('node:crypto');
const skillHash = () => { try { return crypto.createHash('sha1').update(fs.readFileSync(skillZip())).digest('hex').slice(0, 12); } catch { return ''; } };
const skillZip = () => (app.isPackaged
  ? path.join(process.resourcesPath, 'comfort-redesign.zip')
  : path.join(__dirname, '..', 'chatgpt-skill', 'comfort-redesign.zip'));

function findChrome() {
  const env = process.env;
  return [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
    .filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    .find((f) => fs.existsSync(f)) || null;
}

function setupStatus() {
  const st = getSettings();
  return {
    chrome: findChrome(),
    loginOk: A.list('chatgpt').some((a) => a.ok),
    skillOk: A.list('chatgpt').some((a) => a.ok && a.skillOk),
    skillName: st.skillName,
    engine: normEngine(st.engine), geminiOk: A.list('gemini').some((a) => a.ok), geminiEmail: A.get('gemini', A.activeId('gemini'))?.email || '', museOk: A.list('muse').some((a) => a.ok),
    usable: Object.fromEntries(A.ENGINES.map((e) => [e, A.list(e).filter(A.usable).length])), // tài khoản còn lượt
    claudeOk: !!st.claudeOk, claudeInstalled: !!claude.findClaude(), claudeEmail: st.claudeEmail || '',
    claudeLoginUrl, // đang chờ nhân viên dán mã đăng nhập Claude
    outDir: st.outDir,
    // đã tự chọn / xác nhận thư mục lưu (máy cũ đã đổi thư mục khác mặc định cũng tính là đã chọn)
    outDirOk: !!st.outDirChosen || st.outDir !== defaults().outDir,
  };
}
const setupChanged = () => send('setup:update', setupStatus());

ipcMain.handle('setup:status', () => setupStatus());
/**
 * Tải skill của app lên 1 tài khoản ChatGPT (ngầm). Mỗi tài khoản chỉ 1 lượt cài tại 1 thời điểm — 2 lượt chồng nhau
 * -> ChatGPT báo "Couldn't upload this skill" (12/11). quiet = cập nhật nền: lỗi chỉ ghi log, không đánh dấu hỏng.
 */
const installing = new Map(); // id tài khoản -> promise đang cài
function autoInstallSkill(acc, { quiet = false } = {}) {
  if (!installing.has(acc.id)) {
    installing.set(acc.id, (async () => {
      log(`Đang tự cài skill vào ChatGPT · ${A.label(acc)} (chạy ngầm)…`);
      try { return await A.runner('chatgpt', acc.id).installSkill({ ...A.paths('chatgpt', acc), skill: getSettings().skillName, zipPath: skillZip() }, log); }
      catch (e) { log('Cài skill lỗi: ' + (e.message || e)); return { ok: false }; }
    })().finally(() => installing.delete(acc.id)));
  }
  return installing.get(acc.id).then((r) => {
    if (r.ok) A.patch('chatgpt', acc.id, { skillOk: true, skillHash: skillHash() });
    else if (!quiet) A.patch('chatgpt', acc.id, { skillOk: false });
    setupChanged();
    if (!r.ok && !quiet) throw new Error('Chưa chuẩn bị xong tài khoản — bấm Thử lại.');
  });
}
/** Trước khi gửi job: tài khoản phải có skill (đang cài -> chờ; chưa có -> cài). */
async function ensureSkill(acc) {
  if (installing.has(acc.id)) await installing.get(acc.id).catch(() => {});
  const a = A.get('chatgpt', acc.id);
  if (!a?.skillOk) await autoInstallSkill(a);
}

// Kiểm tra ngầm đăng nhập + skill (màn Cài đặt ban đầu). Có skill đúng tên -> xong; chưa có -> tải skill lên.
ipcMain.handle('setup:check', async () => {
  await claudeCheck().catch(() => {}); // Claude: chỉ đọc trạng thái trên máy (~1–2s)
  const acc = setupAcc();
  let r;
  try { r = await A.runner('chatgpt', acc.id).checkSetup({ ...A.paths('chatgpt', acc), skill: getSettings().skillName }, log); }
  catch (e) { log('Kiểm tra lỗi: ' + (e.message || e)); throw new Error('Chưa kiểm tra được — thử lại sau ít phút.'); }
  if (installing.has(acc.id)) await installing.get(acc.id).catch(() => {});
  A.patch('chatgpt', acc.id, { ok: r.loggedIn, skillOk: r.loggedIn && r.skill, checkedAt: new Date().toISOString() });
  setupChanged();
  if (r.loggedIn && !r.skill) await autoInstallSkill(acc);
  return setupStatus();
});
// App mới mang skill khác -> tự cài lại ngầm vào mọi tài khoản ChatGPT đã có skill (lần lượt); job chờ cài xong mới gửi.
function refreshSkillIfChanged() {
  const h = skillHash();
  if (!h) return;
  const todo = A.list('chatgpt').filter((a) => a.ok && a.skillOk && a.skillHash !== h);
  if (!todo.length) return;
  log('Skill đi kèm app đã đổi — tự cập nhật vào các tài khoản ChatGPT…');
  todo.reduce((p, a) => p.then(() => autoInstallSkill(a, { quiet: true }).catch(() => {})), Promise.resolve());
}
// Claude (bước phân tích của job Scale): cài bằng bộ cài chính thức + đăng nhập tài khoản Claude trên trình duyệt.
async function claudeCheck() {
  const s = await claude.status();
  setSettings({ claudeOk: s.loggedIn, claudeEmail: s.email || '' });
  setupChanged();
  return setupStatus();
}
ipcMain.handle('setup:claudeCheck', () => claudeCheck());
ipcMain.handle('setup:claudeCode', (_e, code) => claude.submitCode(code));
ipcMain.handle('setup:claudeOpenLogin', () => claudeLoginUrl && shell.openExternal(claudeLoginUrl));
ipcMain.handle('setup:claudeCancelLogin', () => claude.cancelLogin());
ipcMain.handle('setup:claudeInstall', async () => {
  try { await claude.install(log); } catch (e) { log('Cài Claude lỗi: ' + (e.message || e)); throw new Error('Chưa cài được công cụ phân tích — kiểm tra mạng rồi bấm thử lại.'); }
  return claudeCheck();
});
let claudeLoginUrl = null;
ipcMain.handle('setup:claudeLogin', async () => {
  const s = await claude.login(log, ({ url }) => { claudeLoginUrl = url; setupChanged(); });
  claudeLoginUrl = null;
  await claudeCheck();
  if (!s.loggedIn) throw new Error('Chưa kết nối tài khoản phân tích — bấm Đăng nhập và hoàn tất trên trình duyệt.');
  return setupStatus();
});
// ------------------------------- Tài khoản & mức dùng (⚙ Cài đặt) ----------------
/** Thống kê trong app: job + ảnh đã tạo hôm nay / 7 ngày (kể cả job đã ẩn khỏi danh sách). */
function usageStats() {
  const metas = [];
  try {
    for (const f of fs.readdirSync(jobsStore()).filter((x) => x.endsWith('.json'))) {
      try { metas.push(JSON.parse(fs.readFileSync(path.join(jobsStore(), f), 'utf8'))); } catch {}
    }
  } catch {}
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const t0 = today.getTime(), t7 = t0 - 6 * 86400000;
  const s = { jobsToday: 0, jobs7: 0, imagesToday: 0, images7: 0, analysesToday: 0, analyses7: 0, gem5h: 0, gemToday: 0, gem7: 0, museToday: 0, muse7: 0, byAcc: {} };
  const t5h = Date.now() - 5 * 3600000;
  // 7 ngày (cũ -> hôm nay) cho biểu đồ trên bảng điều khiển
  const p2 = (n) => String(n).padStart(2, '0');
  s.days = Array.from({ length: 7 }, (_, k) => { const d = new Date(t7 + k * 86400000); return { d: `${p2(d.getDate())}/${p2(d.getMonth() + 1)}`, images: 0, jobs: 0 }; });
  const dayIdx = (t) => Math.floor((t - t7) / 86400000);
  for (const m of metas) {
    const c = Date.parse(m.createdAt || '') || 0;
    if (c >= t0) s.jobsToday++;
    if (c >= t7 && s.days[dayIdx(c)]) s.days[dayIdx(c)].jobs++;
    if (c >= t7) { s.jobs7++; if (m.designs?.length) { s.analyses7++; if (c >= t0) s.analysesToday++; } }
    for (const o of m.options || []) {
      if (!o.file || !o.t) continue;
      if (o.t >= t0) s.imagesToday++;
      if (o.t >= t7) { s.images7++; if (s.days[dayIdx(o.t)]) s.days[dayIdx(o.t)].images++; }
      if ((o.engine || m.engine) === 'gemini') { if (o.t >= t5h) s.gem5h++; if (o.t >= t0) s.gemToday++; if (o.t >= t7) s.gem7++; }
      if ((o.engine || m.engine) === 'muse') { if (o.t >= t0) s.museToday++; if (o.t >= t7) s.muse7++; }
      const ak = `${normEngine(o.engine || m.engine)}:${o.acc || 'main'}`; // ảnh theo từng tài khoản
      if (o.t >= t7) { s.byAcc[ak] = s.byAcc[ak] || { today: 0, d7: 0 }; s.byAcc[ak].d7++; if (o.t >= t0) s.byAcc[ak].today++; }
    }
  }
  return s;
}
/** Thông tin cho ⚙ Tài khoản & mức dùng + bảng điều khiển: mọi tài khoản 3 model + thống kê. */
function accountView() {
  // Mức dùng ChatGPT mới nhất (trang tự tải lúc chạy job) -> gộp vào tài khoản.
  for (const { id, m } of A.runners('chatgpt')) {
    const live = m.usageSnapshot?.(), a = A.get('chatgpt', id);
    if (a && live && (!a.usage || Date.parse(live.at) > Date.parse(a.usage.at || 0))) A.patch('chatgpt', id, { usage: live });
  }
  const accounts = {};
  for (const e of A.ENGINES) {
    const act = A.activeId(e);
    accounts[e] = A.list(e).map((a) => ({ ...a, limited: A.isLimited(a), active: a.id === act, installing: e === 'chatgpt' && installing.has(a.id) }));
  }
  const ch = accounts.chatgpt.find((a) => a.active) || accounts.chatgpt[0] || {};
  return {
    claude: getSettings().account?.claude || {},
    // bảng điều khiển + avatar: tài khoản ChatGPT đang dùng
    chatgpt: { email: ch.email || '', ...(ch.info || {}), usage: ch.usage || null },
    accounts, stats: usageStats(),
  };
}
ipcMain.handle('account:get', () => accountView());
// Làm mới: kiểm tra ngầm mọi tài khoản đã đăng nhập (mỗi model lần lượt, các model song song) + trạng thái Claude.
ipcMain.handle('account:refresh', async () => {
  const cut = (pr, ms) => Promise.race([pr, new Promise((r) => setTimeout(() => r(null), ms))]).catch(() => null);
  const [c] = await Promise.all([
    claude.status().catch(() => ({})),
    ...A.ENGINES.map(async (e) => { for (const a of A.list(e)) if (a.ok) await cut(checkAcc(e, a.id), 120000); }),
  ]);
  const prev = getSettings().account || {};
  setSettings({ account: { ...prev, claude: { ...c, usage: prev.claude?.usage || null, usageAt: prev.claude?.usageAt || '', checkedAt: new Date().toISOString() } }, claudeOk: !!c.loggedIn, claudeEmail: c.email || '' });
  setupChanged();
  return accountView();
});

// ------------------------------- Hồ sơ người dùng (avatar góc phải) -----------------
// Tên hiển thị lưu trong settings; ảnh đại diện cắt vuông giữa, thu về 256px, lưu <userData>/avatar.png.
const avatarFile = () => path.join(app.getPath('userData'), 'avatar.png');
function profile() {
  const st = getSettings();
  const has = fs.existsSync(avatarFile());
  return { name: st.profileName || '', avatarUrl: has ? `${pathToFileURL(avatarFile()).href}?t=${st.avatarAt || 0}` : '' };
}
ipcMain.handle('profile:get', () => profile());
ipcMain.handle('profile:setName', (_e, name) => { setSettings({ profileName: String(name || '').trim().slice(0, 40) }); return profile(); });
ipcMain.handle('profile:pickAvatar', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Chọn ảnh đại diện', properties: ['openFile'], filters: [{ name: 'Ảnh PNG / JPG', extensions: ['png', 'jpg', 'jpeg'] }] });
  if (r.canceled || !r.filePaths[0]) return profile();
  const img = nativeImage.createFromPath(r.filePaths[0]);
  if (img.isEmpty()) throw new Error('Không đọc được ảnh này — chọn ảnh PNG hoặc JPG.');
  const { width: w, height: h } = img.getSize(), s = Math.min(w, h);
  const sq = img.crop({ x: Math.floor((w - s) / 2), y: Math.floor((h - s) / 2), width: s, height: s }).resize({ width: 256, height: 256, quality: 'best' });
  fs.writeFileSync(avatarFile(), sq.toPNG());
  setSettings({ avatarAt: Date.now() });
  return profile();
});
ipcMain.handle('profile:clearAvatar', () => { try { fs.unlinkSync(avatarFile()); } catch {} return profile(); });

ipcMain.handle('setup:installSkill', async () => { await autoInstallSkill(setupAcc()); return setupStatus(); });
ipcMain.handle('setup:showSkillFile', () => shell.showItemInFolder(skillZip()));
ipcMain.handle('setup:confirmOutDir', (_e, dir) => { setSettings({ outDir: dir || getSettings().outDir, outDirChosen: true }); return setupStatus(); });
ipcMain.handle('setup:getChrome', () => shell.openExternal('https://www.google.com/chrome/'));
ipcMain.handle('chatgpt:watch', async (_e, on) => { watchOn = !!on; for (const { m } of A.runners('chatgpt')) await Promise.resolve(m.setWatch(watchOn, log)).catch(() => {}); return watchOn; });

// mode: 'redesign' (5 hướng redesign) | 'scale' (research các sàn + 4 mẫu scale + báo cáo).
ipcMain.handle('job:start', (_e, { base64, mimeType, fileName, product, model, color, note, mode, designCode, refs = [], imgNote = '', ratio = '1:1' }) => {
  const prod = P.findProduct(product);
  const scale = mode === 'scale';
  const code = safeName(designCode);
  const base = `${stamp()}-${scale ? 'scale-' : ''}${code ? code : `${slug(prod.name)}-${slug(path.parse(fileName || 'design').name)}`}`;
  let name = base;
  for (let k = 2; fs.existsSync(path.join(getSettings().outDir, name)); k++) name = `${base}-${k}`;
  const dir = path.join(getSettings().outDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(runnerPaths().downloadDir, { recursive: true });
  const ext = (mimeType || 'image/png').split('/')[1].replace('jpeg', 'jpg');
  const designFile = path.join(dir, `design-goc.${ext}`);
  fs.writeFileSync(designFile, Buffer.from(base64, 'base64'));
  // Ảnh tham khảo: design-goc-2.png, -3… (thư mục job vẫn chỉ chứa ảnh)
  const refFiles = (refs || []).slice(0, 5).map((r, i) => {
    const f = path.join(dir, `design-goc-${i + 2}.${(r.mimeType || 'image/png').split('/')[1].replace('jpeg', 'jpg')}`);
    fs.writeFileSync(f, Buffer.from(r.base64, 'base64'));
    return f;
  });
  const job = {
    id: ++seq, name, dir, designFile, design: { base64, mimeType },
    mode: scale ? 'scale' : 'redesign', engine: curEngine(), report: '', designCode: code, refFiles, imgNote: String(imgNote || '').trim(), ratio: normRatio(ratio),
    product: prod.name, model: prod.wear ? (model || 'woman') : '', color: prod.cc ? (color || '') : '', note: note || '',
    code: jobCode(scale ? 'SC' : 'CR'), createdAt: new Date().toISOString(), step: 'queue', stepAt: new Date().toISOString(),
    stage: 'queued', running: false, error: null, convUrl: null, options: [],
  };
  // Job Scale chưa có mẫu nào: mẫu chỉ có sau khi nhân viên chọn hướng (job:pick).
  job.options = Array.from({ length: scale ? 0 : P.NUM_OPTIONS }, (_, i) => ({ name: `Mẫu ${i + 1}`, shirt_color: job.color, summary: '', status: 'wait', file: null, error: null, t: 0 }));
  jobs.push(job);
  saveJobFile(job);
  if (runningCount() >= maxParallel()) jlog(job)(`Xếp hàng — đang chạy ${runningCount()}/${maxParallel()} job.`);
  pump();
  return job.id;
});

// Tạo lại 1 mẫu: gửi "Regenerate #N" vào đúng hội thoại Work của job (mở tab riêng).
// Mỗi mẫu có ô mô tả riêng (note). Các lần tạo lại trong CÙNG 1 job chạy lần lượt (cùng 1 hội thoại
// ChatGPT — gửi song song sẽ lẫn ảnh giữa các mẫu); mẫu đang chờ hiện "Chờ tạo lại".
ipcMain.handle('job:regen', (_e, id, i, note, ratio) => {
  const job = findJob(id);
  const o = job?.options[i];
  if (!o || job.running || o.regen || (!job.convUrl && !job.designs?.length)) return;
  o.regen = 'wait'; o.regenNote = String(note || '').trim(); o.regenRatio = normRatio(ratio || o.ratio || job.ratio); o.error = null; update();
  job.regenChain = (job.regenChain || Promise.resolve()).then(() => regenOne(job, i)).catch(() => {});
});

async function regenOne(job, i) {
  const o = job.options[i];
  o.regen = 'run'; o.status = 'run'; update();
  try {
    const ratio = normRatio(o.regenRatio || o.ratio || job.ratio);
    if (o.regenNote) jlog(job)(`Tạo lại mẫu ${i + 1} với mô tả: ${o.regenNote}`);
    jlog(job)(`Tạo lại mẫu ${i + 1} — tỉ lệ ${ratio}.`);
    const eng = curEngine();
    const loadRefs = () => (job.refFiles || []).filter((f) => fs.existsSync(f)).map((f) => ({ base64: fs.readFileSync(f).toString('base64'), mimeType: `image/${path.extname(f).slice(1).replace('jpg', 'jpeg')}` }));
    if (!job.design) job.design = { base64: fs.readFileSync(job.designFile).toString('base64'), mimeType: `image/${path.extname(job.designFile).slice(1).replace('jpg', 'jpeg')}` };
    if (eng === 'gemini' || eng === 'muse') {
      await runImages(job, loadRefs(), { product: job.product, model: job.model, color: job.color, note: job.note, ratio }, i, o.regenNote, eng);
      if (o.status === 'error' || (o.error && o.error.startsWith('Tạo lại chưa được'))) throw new Error(o.error.replace(/^Tạo lại chưa được: /, ''));
      o.regen = null; saveJobFile(job); update();
      return;
    }
    // ChatGPT: gửi "Regenerate #N" vào hội thoại cũ nếu tài khoản giữ hội thoại còn dùng được; không thì
    // (job từng chạy Gemini/Muse, chưa có hội thoại, tài khoản đó hết lượt) -> hội thoại mới chỉ với brief mẫu này.
    const pin = A.get('chatgpt', job.chatAccount || 'main');
    const inConv = !!job.convUrl && normEngine(job.engine) === 'chatgpt' && A.usable(pin) && !chatgptLimit(pin);
    if (!inConv && job.designs?.length) {
      const refImgs = loadRefs();
      const d = pickedDesigns(job)[i];
      const brief = P.briefFile({ product: job.product, model: job.model, color: job.color, ratio, note: [job.note, o.regenNote && `Change requested: ${o.regenNote}`].filter(Boolean).join(' · '),
        designs: [d], kind: job.mode === 'scale' ? 'scale' : 'redesign', refCount: refImgs.length, imgNote: job.imgNote });
      const r = await withAccount('chatgpt', jlog(job), (acc) => A.runner('chatgpt', acc.id).workTask({ ...A.paths('chatgpt', acc), key: `${job.id}-r${i}`, skill: getSettings().skillName, message: '', expect: 1,
        images: [job.design, ...refImgs, { fileName: P.BRIEF_FILE, text: brief }] }, jlog(job)).then((x) => ({ ...x, acc: acc.id })));
      if (!r.files.length) throw new Error('ChatGPT không tạo lại được.');
      r.files.slice(0, -1).forEach((f) => { try { fs.unlinkSync(f); } catch {} });
      saveOption(job, i, r.files[r.files.length - 1], ratio, 'chatgpt', r.acc);
      applyDesigns(job);
      o.regen = null; saveJobFile(job); update();
      return;
    }
    if (!pin) throw new Error('Tài khoản ChatGPT chứa hội thoại của job đã bị xoá.');
    const r = await A.runner('chatgpt', pin.id).workTask({ ...A.paths('chatgpt', pin), key: `${job.id}-r${i}`, url: job.convUrl, message: P.regenMessage(i + 1, o.regenNote, ratio), images: [], expect: 1 }, jlog(job));
    applyInfo(o, P.parseLines(r.reply).slice(-1)[0]);
    if (!r.files.length) throw new Error('ChatGPT không tạo lại được.');
    r.files.slice(0, -1).forEach((f) => { try { fs.unlinkSync(f); } catch {} });
    saveOption(job, i, r.files[r.files.length - 1], ratio, 'chatgpt', pin.id);
  } catch (e) {
    o.status = o.file ? 'done' : 'error'; // tạo lại lỗi thì vẫn giữ ảnh cũ
    o.error = 'Tạo lại chưa được: ' + (e.message || String(e));
    jlog(job)(`❌ Tạo lại mẫu ${i + 1}: ${e.message || e}`);
  }
  o.regen = null;
  saveJobFile(job);
  update();
}

// Lấy kết quả từ hội thoại Work (khi app lỗi/hết giờ chờ mà ChatGPT vẫn làm tiếp).
ipcMain.handle('job:collect', (_e, id) => { const job = findJob(id); if (job?.convUrl && !job.running) runAll(job, true); });

// Bỏ job đang xếp hàng (chưa chạy) hoặc xoá job đã xong khỏi danh sách (file vẫn giữ).
ipcMain.handle('job:remove', (_e, id) => {
  const k = jobs.findIndex((j) => j.id === id);
  if (k < 0 || jobs[k].running || jobs[k].options.some((o) => o.status === 'run')) return;
  jobs[k].hidden = true; saveJobFile(jobs[k]);
  jobs.splice(k, 1);
  update();
});

// Huỷ: job đang chờ -> bỏ khỏi hàng; đang chạy -> đóng cửa sổ Chrome của job.
ipcMain.handle('job:cancel', async (_e, id) => {
  const job = findJob(id);
  if (!job) return;
  if (job.stage === 'queued' && !job.running) {
    job.stage = 'cancelled'; job.error = 'Đã huỷ.'; job.step = null;
    job.options.forEach((o) => { if (o.status !== 'done') { o.status = 'error'; o.error = 'Đã huỷ.'; } });
    saveJobFile(job); update();
  } else if (job.running) {
    job.cancelled = true;
    claude.cancel(job.id);
    for (const { m } of A.runners('chatgpt')) await m.cancel(job.id).catch(() => {});
  }
});

// Thử lại: chạy lại job lỗi/huỷ từ đầu (hội thoại mới), giữ các mẫu đã xong.
// Chọn hướng scale (chỉ số trong job.designs) -> tạo mẫu + xếp hàng chặng vẽ bằng ChatGPT.
ipcMain.handle('job:pick', (_e, id, picks) => {
  const job = findJob(id);
  if (!job || job.mode !== 'scale' || job.stage !== 'review' || job.running) return;
  const idx = [...new Set((picks || []).map(Number))].filter((k) => job.designs?.[k]).sort((a, b) => a - b);
  if (!idx.length) return;
  job.picked = idx;
  job.options = idx.map(() => ({ name: '', shirt_color: job.color, summary: '', status: 'wait', file: null, error: null, t: 0 }));
  applyDesigns(job);
  job.stage = 'queued'; job.error = null; job.step = 'queue'; job.stepAt = new Date().toISOString();
  jlog(job)(`Đã chọn ${idx.length} hướng: ${idx.map((k) => k + 1).join(', ')} — xếp hàng tạo ảnh.`);
  saveJobFile(job);
  pump();
});

ipcMain.handle('job:retry', (_e, id) => {
  const job = findJob(id);
  if (!job || job.running || !['error', 'cancelled'].includes(job.stage)) return;
  job.stage = 'queued'; job.error = null; job.step = 'queue'; job.stepAt = new Date().toISOString();
  job.options.forEach((o) => { if (o.status !== 'done') { o.status = 'wait'; o.error = null; } });
  saveJobFile(job);
  pump();
});

ipcMain.handle('open:conv', (_e, id) => { const u = findJob(id)?.convUrl; if (u) shell.openExternal(u); });
ipcMain.handle('colors', () => P.COLORS);
ipcMain.handle('catalog', () => ({ products: P.catalogGroups(), models: P.MODELS, defaultProduct: P.DEFAULT_PRODUCT }));
// Sản phẩm tự thêm: lưu trong settings.customProducts (mỗi máy một danh sách), nạp vào prompts khi mở app.
const loadCustomProducts = () => P.setCustomProducts(getSettings().customProducts || []);
ipcMain.handle('products:list', () => getSettings().customProducts || []);
ipcMain.handle('products:save', (_e, item, oldName) => {
  const name = String(item?.name || '').replace(/\s+/g, ' ').trim().slice(0, 50);
  if (!name) throw new Error('Nhập tên sản phẩm.');
  const list = (getSettings().customProducts || []).filter((p) => p.name !== oldName);
  const builtIn = P.PRODUCTS.flatMap((g) => g.items).some((p) => p.name.toLowerCase() === name.toLowerCase());
  if (builtIn || list.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new Error(`Đã có sản phẩm tên "${name}".`);
  list.push({ name, wear: !!item.wear, cc: !!item.cc });
  setSettings({ customProducts: list });
  loadCustomProducts();
  return list;
});
ipcMain.handle('products:delete', (_e, name) => {
  const list = (getSettings().customProducts || []).filter((p) => p.name !== name);
  setSettings({ customProducts: list });
  loadCustomProducts();
  return list;
});
ipcMain.handle('jobs:get', () => jobs.map(snap));
ipcMain.handle('open:dir', (_e, id) => { const j = findJob(id); if (j) shell.openPath(j.dir); });
ipcMain.handle('open:file', (_e, f) => f && shell.showItemInFolder(f));

// ------------------------------- Window -------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 1040, minHeight: 640,
    backgroundColor: '#f4f5f7', autoHideMenuBar: true, title: 'Comfort Redesign',
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

app.whenReady().then(() => {
  try { if (fs.statSync(logFile()).size > 2e6) fs.unlinkSync(logFile()); } catch {}
  loadCustomProducts(); loadHistory(); createWindow();
  refreshSkillIfChanged();
  // Lỗi kiểm tra cập nhật không bao giờ được chặn app khởi động.
  try { setupAutoUpdate(); } catch (e) { log('[update] lỗi khởi tạo: ' + (e?.message || e)); }
});

// ------------------------------- Tự cập nhật (GitHub Releases) -------------------------------
// Bản cài (Setup): mở app + mỗi 4 giờ kiểm tra, có bản mới thì tải ngầm, báo "Khởi động lại & cập nhật"
// (hoặc tắt app là tự cài). Bản portable không tự thay được -> chỉ báo có bản mới + link tải bộ cài.
// Feed đọc từ resources/app-update.yml (electron-builder bỏ mục "build" khỏi package.json khi đóng gói).
let updState = null; // { state: 'downloading' | 'ready' | 'available', version, url? }
function setupAutoUpdate() {
  if (!app.isPackaged) return;
  const { autoUpdater } = require('electron-updater');
  const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
  let owner = 'Mid-4', repo = 'Redesign';
  try {
    const y = fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8');
    owner = /^owner:\s*(\S+)/m.exec(y)?.[1] || owner;
    repo = /^repo:\s*(\S+)/m.exec(y)?.[1] || repo;
  } catch { /* mặc định */ }
  autoUpdater.autoDownload = !portable;
  autoUpdater.autoInstallOnAppQuit = !portable;
  const tell = (st) => { updState = st; send('update:status', st); };
  autoUpdater.on('update-available', (i) => {
    log(`[update] có bản mới ${i.version}`);
    tell(portable ? { state: 'available', version: i.version, url: `https://github.com/${owner}/${repo}/releases/latest` } : { state: 'downloading', version: i.version });
  });
  autoUpdater.on('update-downloaded', (i) => { log(`[update] đã tải ${i.version}`); tell({ state: 'ready', version: i.version }); });
  autoUpdater.on('update-not-available', (i) => log(`[update] đang là bản mới nhất ${i?.version || ''}`));
  autoUpdater.on('error', (e) => log('[update] ' + (e?.message || e))); // mất mạng / GitHub lỗi: lần sau kiểm tra lại
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 4 * 60 * 60 * 1000);
  ipcMain.handle('update:install', () => {
    if (jobs.some((j) => j.running || j.options.some((o) => o.status === 'run'))) {
      return { ok: false, error: 'Đang có job chạy — đợi xong (hoặc huỷ) rồi cập nhật.' };
    }
    autoUpdater.quitAndInstall(true, true);
    return { ok: true };
  });
}
ipcMain.handle('update:get', () => updState);
ipcMain.handle('app:version', () => app.getVersion());
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { A.closeAll(); });
