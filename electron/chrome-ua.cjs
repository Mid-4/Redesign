// UA của Chrome ẩn (headless) có chữ "HeadlessChrome" -> web dễ nhận ra / chặn. Thay bằng UA Chrome thường
// cùng phiên bản bản Chrome đã cài (đọc tên thư mục phiên bản trong thư mục cài Chrome).
const fs = require('node:fs');
const path = require('node:path');

let cached;
function normalUA() {
  if (cached !== undefined) return cached;
  cached = undefined;
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter(Boolean).map((r) => path.join(r, 'Google', 'Chrome', 'Application'));
  for (const r of roots) {
    try {
      const v = fs.readdirSync(r).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d)).sort((a, b) => parseInt(b) - parseInt(a))[0];
      if (v) { cached = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v.split('.')[0]}.0.0.0 Safari/537.36`; break; }
    } catch {}
  }
  return cached;
}

module.exports = { normalUA };
