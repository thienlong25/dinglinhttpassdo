// Đọc file Excel mã vận chuyển -> [{ phone, code }]
// - File báo cáo SPX: cột A = mã vận đơn, cột N = số điện thoại người nhận.
// - File mẫu 2 cột (Số điện thoại, Mã vận chuyển) hoặc không có tiêu đề: tự nhận diện.
const PHONE_RE = /(sđt|sdt|điện thoại|dien thoai|phone|tel)/i;
const CODE_RE = /(mã|ma\b|vận|van don|tracking|code|ship)/i;
const SPX_CODE_COL = 0; // cột A
const SPX_PHONE_COL = 13; // cột N

export function fixVnPhone(value) {
  let digits = String(value ?? "").trim();
  if (digits.startsWith("+84")) digits = "0" + digits.slice(3);
  digits = digits.replace(/\D/g, "");
  if (digits.startsWith("84") && digits.length >= 11) digits = "0" + digits.slice(2);
  if (digits.length === 9) digits = "0" + digits; // Excel làm mất số 0 đầu
  return digits;
}

function isSpxReport(rows) {
  return rows.slice(0, 6).some((row) => /tracking no|mã vận đơn/i.test(String(row[SPX_CODE_COL] ?? "")) && /phone|điện thoại/i.test(String(row[SPX_PHONE_COL] ?? "")));
}

export function parseTrackingRows(rows) {
  let phoneCol = 0;
  let codeCol = 1;
  let start = 0;

  if (isSpxReport(rows)) {
    phoneCol = SPX_PHONE_COL;
    codeCol = SPX_CODE_COL;
  } else {
    const headerIndex = rows.findIndex((row) => row.some((c) => PHONE_RE.test(String(c))) && row.some((c) => CODE_RE.test(String(c)) && !PHONE_RE.test(String(c))));
    if (headerIndex >= 0) {
      phoneCol = rows[headerIndex].findIndex((c) => PHONE_RE.test(String(c)));
      codeCol = rows[headerIndex].findIndex((c, i) => i !== phoneCol && CODE_RE.test(String(c)));
      start = headerIndex + 1;
    }
  }

  return rows
    .slice(start)
    .map((row) => ({ phone: fixVnPhone(row[phoneCol]), code: String(row[codeCol] ?? "").trim() }))
    .filter((entry) => entry.phone.length >= 10 && entry.code);
}
