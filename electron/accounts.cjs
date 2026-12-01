// ============================================================================
// accounts.cjs — NHIỀU TÀI KHOẢN cho 3 model tạo ảnh (ChatGPT / Gemini / Muse) + tự xoay vòng.
//
// - Mỗi tài khoản = 1 profile Chrome riêng + 1 BẢN RIÊNG của runner (nạp lại module -> trạng thái riêng:
//   Chrome, hàng đợi, mức dùng…). Tài khoản đầu ('main') dùng lại profile cũ -> máy đang dùng không phải đăng nhập lại.
// - Chọn tài khoản: tài khoản đang dùng (active) nếu còn dùng được, không thì tài khoản kế tiếp đã đăng nhập
//   và chưa hết lượt. Hết lượt -> đánh dấu `limitedUntil` (giờ reset nếu biết, không thì +5 giờ) rồi chuyển.
// - Lưu trong settings.json: accounts = { chatgpt: [acc], gemini: [acc], muse: [acc] }, active = { engine: id }.
//   acc = { id, label, ok, email, checkedAt, limitedUntil, limitMsg, ... (thông tin riêng từng model) }
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');

const ENGINES = ['chatgpt', 'gemini', 'muse'];
const NAME = { chatgpt: 'ChatGPT', gemini: 'Gemini', muse: 'Muse' };
const FILE = { chatgpt: './chatgpt-runner.cjs', gemini: './gemini-runner.cjs', muse: './muse-runner.cjs' };
const LEGACY_DIR = { chatgpt: 'chatgpt-profile', gemini: 'gemini-profile', muse: 'muse-profile' };
const TEMP_DIR = { chatgpt: 'comfort-redesign', gemini: 'comfort-redesign-gemini', muse: 'comfort-redesign-muse' };
const COOLDOWN_MS = 5 * 3600 * 1000; // không biết giờ reset -> tạm nghỉ 5 giờ (bấm "Dùng lại ngay" để bỏ)

let D = null; // { getSettings, setSettings, userData, temp }
const inst = new Map(); // 'engine:id' -> module runner riêng của tài khoản
let onCreate = () => {};

function init(deps) {
  D = deps;
  migrate();
}

/** Lần đầu chạy bản nhiều tài khoản: chuyển trạng thái 1 tài khoản cũ thành tài khoản 'main' của mỗi model. */
function migrate() {
  const st = D.getSettings();
  const acc = st.accounts || {};
  if (ENGINES.every((e) => Array.isArray(acc[e]) && acc[e].length)) return;
  const base = { id: 'main', label: 'Tài khoản 1' };
  const next = {
    chatgpt: acc.chatgpt?.length ? acc.chatgpt : [{
      ...base, ok: !!st.loginOk, skillOk: !!st.skillOk, skillHash: st.skillHash || '',
      ...(st.account?.chatgpt?.email ? { email: st.account.chatgpt.email, info: st.account.chatgpt } : {}),
    }],
    gemini: acc.gemini?.length ? acc.gemini : [{
      ...base, ok: !!st.geminiOk, email: st.geminiEmail || '', expires: st.geminiExpires || '', usage: st.geminiUsage || null,
      checkedAt: st.geminiCheckedAt || '', ...(st.geminiLimit ? { limitedUntil: new Date(Date.parse(st.geminiLimit.at) + COOLDOWN_MS).toISOString(), limitMsg: st.geminiLimit.msg } : {}),
    }],
    muse: acc.muse?.length ? acc.muse : [{ ...base, ok: !!st.museOk, checkedAt: st.museCheckedAt || '' }],
  };
  D.setSettings({ accounts: next, active: { chatgpt: 'main', gemini: 'main', muse: 'main', ...(st.active || {}) } });
}

const all = () => D.getSettings().accounts || {};
const list = (engine) => all()[engine] || [];
const get = (engine, id) => list(engine).find((a) => a.id === id) || null;
function save(engine, arr) { D.setSettings({ accounts: { ...all(), [engine]: arr } }); }
function patch(engine, id, p) {
  save(engine, list(engine).map((a) => (a.id === id ? { ...a, ...p } : a)));
  return get(engine, id);
}

const isLimited = (a) => !!(a?.limitedUntil && Date.parse(a.limitedUntil) > Date.now());
const usable = (a) => !!(a && a.ok && !isLimited(a));
const activeId = (engine) => (D.getSettings().active || {})[engine] || list(engine)[0]?.id;
function setActive(engine, id) { D.setSettings({ active: { ...(D.getSettings().active || {}), [engine]: id } }); }
const label = (a) => (a ? (a.email || a.label || a.id) : '');

/** Tài khoản sẽ dùng: đang dùng (nếu còn dùng được) -> tài khoản kế tiếp trong danh sách. null = hết tài khoản. */
function pick(engine, exclude = []) {
  const arr = list(engine).filter((a) => !exclude.includes(a.id));
  const cur = arr.find((a) => a.id === activeId(engine));
  const a = usable(cur) ? cur : arr.find(usable) || null;
  if (a && a.id !== activeId(engine)) setActive(engine, a.id);
  return a;
}

function markLimited(engine, id, until, msg) {
  const t = until && Date.parse(until) > Date.now() ? new Date(until).toISOString() : new Date(Date.now() + COOLDOWN_MS).toISOString();
  return patch(engine, id, { limitedUntil: t, limitMsg: String(msg || '').slice(0, 300) });
}
const clearLimit = (engine, id) => patch(engine, id, { limitedUntil: '', limitMsg: '' });

/** Lỗi khi không còn tài khoản dùng được (code NO_ACCOUNT -> dừng job, báo rõ lý do). */
function noAccountError(engine) {
  const arr = list(engine);
  const lim = arr.filter((a) => a.ok && isLimited(a)).sort((x, y) => Date.parse(x.limitedUntil) - Date.parse(y.limitedUntil));
  const hhmm = (t) => new Date(t).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  const msg = lim.length
    ? `Tất cả tài khoản ${NAME[engine]} đã hết lượt (sớm nhất dùng lại lúc ${hhmm(lim[0].limitedUntil)}) — thêm tài khoản hoặc đổi sang model khác.`
    : `${NAME[engine]} chưa đăng nhập — mở ⚙ Cài đặt → Tài khoản & mức dùng → ${NAME[engine]} → Đăng nhập.`;
  return Object.assign(new Error(msg), { code: 'NO_ACCOUNT' });
}

/** Thư mục profile Chrome + thư mục tạm của tài khoản. */
function paths(engine, a) {
  const id = typeof a === 'string' ? a : a.id;
  return {
    profileDir: id === 'main' ? path.join(D.userData, LEGACY_DIR[engine]) : path.join(D.userData, 'profiles', `${engine}-${id}`),
    downloadDir: path.join(D.temp, TEMP_DIR[engine], ...(id === 'main' ? [] : [id])),
  };
}

/** Nạp 1 bản riêng của module runner (biến trong module = trạng thái riêng của tài khoản). */
function freshRequire(rel) {
  const file = require.resolve(rel);
  const saved = require.cache[file];
  delete require.cache[file];
  try { return require(file); } finally { delete require.cache[file]; if (saved) require.cache[file] = saved; }
}
function runner(engine, id) {
  const k = `${engine}:${id}`;
  if (!inst.has(k)) { const m = freshRequire(FILE[engine]); inst.set(k, m); onCreate(engine, m); }
  return inst.get(k);
}
const runners = (engine) => [...inst].filter(([k]) => k.startsWith(`${engine}:`)).map(([k, m]) => ({ id: k.slice(engine.length + 1), m }));

function add(engine) {
  const arr = list(engine);
  const n = Math.max(0, ...arr.map((a) => Number(/(\d+)$/.exec(a.label || '')?.[1]) || 0)) + 1;
  const a = { id: `a${Date.now().toString(36)}`, label: `Tài khoản ${n}`, ok: false };
  save(engine, [...arr, a]);
  return a;
}

async function remove(engine, id) {
  const m = inst.get(`${engine}:${id}`);
  inst.delete(`${engine}:${id}`);
  await Promise.resolve(m?.close?.()).catch(() => {});
  const dir = paths(engine, id).profileDir;
  save(engine, list(engine).filter((a) => a.id !== id));
  if (activeId(engine) === id) setActive(engine, list(engine)[0]?.id || '');
  // Chrome vừa đóng có thể còn giữ file vài giây -> xoá muộn, lỗi thì bỏ qua.
  setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }, 3000);
}

const fmtWhen = (t) => (t ? new Date(t).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) : '');
/**
 * Chạy fn(acc) bằng tài khoản đang dùng của model; tài khoản hết lượt / mất đăng nhập -> đánh dấu rồi chạy lại
 * bằng tài khoản kế tiếp. Hết tài khoản -> lỗi NO_ACCOUNT.
 *  - classify(engine, acc, err) -> { limit, until } | { login } | null (lỗi khác: ném ra như cũ)
 *  - before(acc, logf) -> { limit, until, msg } để bỏ qua tài khoản trước khi chạy (VD mức dùng đã hết); ném lỗi = bỏ qua
 */
async function withAccount(engine, logf, fn, { classify = () => null, before = null, isCancelled = () => false, onChange = () => {} } = {}) {
  const tried = [];
  for (;;) {
    const acc = pick(engine, tried);
    if (!acc) throw noAccountError(engine);
    if (before) {
      let skip = null;
      try { skip = await before(acc, logf); } catch (e) { logf(`⚠️ ${NAME[engine]} · ${label(acc)}: ${e.message || e} — thử tài khoản khác.`); tried.push(acc.id); continue; }
      if (skip?.limit) {
        const a = markLimited(engine, acc.id, skip.until, skip.msg);
        logf(`⚠️ ${NAME[engine]} · ${label(acc)} đã hết lượt (dùng lại lúc ${fmtWhen(a.limitedUntil)}) — chuyển tài khoản khác.`);
        tried.push(acc.id); onChange(); continue;
      }
    }
    try { return await fn(acc); } catch (e) {
      if (isCancelled()) throw e;
      const pb = classify(engine, acc, e);
      if (!pb) throw e;
      if (pb.limit) {
        const a = markLimited(engine, acc.id, pb.until, e.message);
        logf(`⚠️ ${NAME[engine]} · ${label(acc)} hết lượt (dùng lại lúc ${fmtWhen(a.limitedUntil)}) — chuyển tài khoản khác.`);
      } else {
        patch(engine, acc.id, { ok: false });
        logf(`⚠️ ${NAME[engine]} · ${label(acc)} chưa đăng nhập / hết phiên — chuyển tài khoản khác.`);
      }
      tried.push(acc.id); onChange();
    }
  }
}

const closeAll = () => Promise.all([...inst.values()].map((m) => Promise.resolve(m.close?.()).catch(() => {})));

module.exports = {
  ENGINES, NAME, init, list, get, patch, pick, usable, isLimited, activeId, setActive, label,
  markLimited, clearLimit, noAccountError, paths, runner, runners, add, remove, closeAll, withAccount, fmtWhen,
  setOnCreate: (fn) => { onCreate = fn; },
};
