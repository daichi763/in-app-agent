import { expect, it } from "vitest";
import { redact } from "../src/redact";

it.each([
  ["電話は090-1234-5678です", "電話は***です"],
  ["連絡先 0312345678", "連絡先 ***"],
  ["+81 90 1234 5678 まで", "*** まで"],
  ["mail: a.b@example.co.jp", "mail: ***"],
  ["〒150-0001 東京都渋谷区神宮前1-2-3、よろしく", "*** ***、よろしく"],
  ["住所は150-0001 大阪府大阪市北区1-1\n以上", "住所は*** ***\n以上"],
])("masks %s", (input, out) => expect(redact(input)).toBe(out));

it.each([
  "12/16 09:00〜15:00 3名",
  "残業 38.5 時間（上限45時間）",
  "打刻修正 2件、15分",
  "2026-12-15 の日報",
  "社員番号 E0012 の 10件",
  "東京都の店舗で欠員 1名",
])("keeps business numbers: %s", (s) => expect(redact(s)).toBe(s));
