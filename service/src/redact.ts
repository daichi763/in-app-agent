// Masks contact details before text is stored: phone numbers, e-mail addresses,
// postal codes and the address that follows a postal code. Business numbers
// (dates, times, counts, hours) are left alone.

const MASK = "***";

const PREFECTURES =
  "北海道|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|東京都|神奈川県|新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|京都府|大阪府|兵庫県|奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const INTL_PHONE = /\+81[\s-]?\(?\d{1,4}\)?[\s-]?\d{1,4}[\s-]?\d{3,4}/g;
// Starts with 0 or an area code in parentheses; digits, hyphens, parentheses and single spaces; 10–11 digits in all.
const DOMESTIC_PHONE = /(?<![\d.+-])(?:\(0\d{1,4}\) ?|0)(?:[\d()-]| (?=[\d(]))*\d(?![\d.-])/g;
const POSTAL_AND_ADDRESS = new RegExp(`(?:〒\\s*)?(?<![\\d-])\\d{3}-\\d{4}(?![\\d-])(?:(\\s*)(?:${PREFECTURES})[^、。,，\\n]*)?`, "g");

/**
 * Same length as the input (one UTF-16 unit for one): full-width digits, parentheses,
 * plus and spaces become ASCII and every dash-like mark becomes "-", so one set of
 * patterns covers what a Japanese IME types. Matches are cut from the original text.
 */
function normalize(text: string): string {
  return text.replace(/[０-９（）＋　－−‐‑‒–—―ー]/g, (c) => {
    const code = c.charCodeAt(0);
    if (code >= 0xff10 && code <= 0xff19) return String.fromCharCode(code - 0xfee0);
    return ({ "（": "(", "）": ")", "＋": "+", "　": " " } as Record<string, string>)[c] ?? "-";
  });
}

type Hit = { start: number; end: number; out: string };

export function redact(text: string): string {
  const norm = normalize(text);
  const hits: Hit[] = [];
  const free = (start: number, end: number) => hits.every((h) => end <= h.start || start >= h.end);
  const scan = (re: RegExp, out: (m: RegExpExecArray) => string | null) => {
    for (const m of norm.matchAll(re)) {
      const start = m.index!;
      const end = start + m[0].length;
      const o = out(m);
      if (o !== null && free(start, end)) hits.push({ start, end, out: o });
    }
  };
  scan(EMAIL, () => MASK);
  scan(INTL_PHONE, () => MASK);
  scan(DOMESTIC_PHONE, (m) => {
    const digits = m[0].replace(/\D/g, "").length;
    return digits >= 10 && digits <= 11 && !/--|\(\(|\)\)/.test(m[0]) ? MASK : null;
  });
  scan(POSTAL_AND_ADDRESS, (m) => (m[1] === undefined ? MASK : `${MASK}${m[1]}${MASK}`));
  hits.sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const h of hits) {
    out += text.slice(at, h.start) + h.out;
    at = h.end;
  }
  return out + text.slice(at);
}
