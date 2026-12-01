// Lấy kết quả phân tích (JSON) từ câu trả lời CHỮ của AI web (ChatGPT / Gemini / Muse).
// AI hay: bọc trong ```json, thêm chữ trước/sau, dùng ngoặc kép cong, xuống dòng thật trong chuỗi, dấu phẩy thừa
// -> cắt object theo ngoặc, sửa các lỗi đó rồi mới JSON.parse.

// Cắt object JSON bắt đầu tại vị trí i (đếm ngoặc, bỏ qua ngoặc trong chuỗi).
function objectAt(text, i) {
  let depth = 0, str = false, esc = false;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(i, j + 1);
  }
  return null;
}

// Xuống dòng / tab thật nằm TRONG chuỗi -> \n, \t (JSON không cho phép).
function escapeControlsInStrings(s) {
  let out = '', str = false, esc = false;
  for (const c of s) {
    if (str) {
      if (esc) { esc = false; out += c; continue; }
      if (c === '\\') { esc = true; out += c; continue; }
      if (c === '"') { str = false; out += c; continue; }
      if (c === '\n') { out += '\\n'; continue; }
      if (c === '\r') continue;
      if (c === '\t') { out += '\\t'; continue; }
      out += c;
    } else { if (c === '"') str = true; out += c; }
  }
  return out;
}

function tryParse(raw) {
  const trailing = (s) => s.replace(/,\s*([}\]])/g, '$1');
  const fixes = [
    (s) => s,
    (s) => escapeControlsInStrings(s),
    (s) => escapeControlsInStrings(trailing(s)),
    (s) => escapeControlsInStrings(trailing(s.replace(/[“”]/g, '"'))), // ngoặc cong làm dấu chuỗi (hiếm)
  ];
  for (const f of fixes) { try { return JSON.parse(f(raw)); } catch {} }
  return null;
}

/** Object JSON CUỐI CÙNG trong text có khoá `key` (VD "designs"). */
function lastObjectWithKey(text, key) {
  const t = String(text || '');
  const re = new RegExp(`\\{\\s*["“]${key}["”]\\s*:`, 'g');
  const starts = [];
  for (let m = re.exec(t); m; m = re.exec(t)) starts.push(m.index);
  for (const i of starts.reverse()) {
    const raw = objectAt(t, i);
    const j = raw && tryParse(raw);
    if (j) return j;
  }
  return null;
}

/**
 * Kết quả phân tích { report, designs[5] } từ các khối code (nếu có) + toàn bộ chữ trả lời. null = không đọc được.
 * Chấp nhận object bắt đầu bằng "report_md" hoặc "designs".
 */
function extractAnalysis(text, blocks = []) {
  const cands = [];
  for (const b of blocks) { const j = tryParse(String(b).trim()); if (j) cands.push(j); }
  for (const k of ['report_md', 'designs']) { const j = lastObjectWithKey(text, k); if (j) cands.push(j); }
  for (const b of blocks) for (const k of ['report_md', 'designs']) { const j = lastObjectWithKey(b, k); if (j) cands.push(j); }
  const ok = cands.find((j) => Array.isArray(j?.designs) && j.designs.length >= 5 && j.designs.every((d) => d && d.brief && d.name));
  if (!ok) return null;
  const designs = ok.designs.slice(0, 5).map((d) => ({
    name: String(d.name || '').trim(), shirt_color: String(d.shirt_color || '').trim(), summary_vi: String(d.summary_vi || '').trim(),
    brief: String(d.brief || '').trim(), ip_risk: ['low', 'medium', 'high'].includes(d.ip_risk) ? d.ip_risk : 'low', ip_reason: String(d.ip_reason || '').trim(),
  }));
  return { report: String(ok.report_md || '').trim(), designs };
}

module.exports = { extractAnalysis, lastObjectWithKey, tryParse };
