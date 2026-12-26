// Words that keep Mimo's hands off: operations it only points at, and fields the user fills in alone.
// Compared without spaces and with full-width letters folded, so 「請 求」 and 「ﾛｰﾙ」 count too.

const flat = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");

/** Deleting, stopping, leaving, money, permissions, accounts. 取り消 and 振り込 also cover 取り消す and 振り込む. */
const CAREFUL = [
  "削除", "消去", "取り消", "取消", "無効", "停止", "解約", "退会", "退職", "支払", "前払", "振込", "振り込", "送金", "返金", "請求",
  "権限", "ロール", "役割", "パスワード", "アカウント",
];
/** A press that may save or send. When a value was refused in silence, all learning sees is a read. */
const SAVES = [
  "保存", "登録", "作成", "追加", "更新", "変更", "送信", "申請", "承認", "確定", "公開", "提出", "投稿", "予約", "完了", "実行", "決定", "はい", "OK",
];
/** What the user types themselves: writing it to Mimo would send it to the AI. */
const PRIVATE = ["パスワード", "電話", "メール", "住所", "郵便", "生年月日", "誕生日", "給与", "時給", "単価", "口座", "連絡先"];

const has = (text: string, words: string[]) => {
  const t = flat(text);
  return words.some((w) => t.includes(w));
};

export const isSensitive = (text: string): boolean => has(text, CAREFUL);
export const isPrivateLabel = (text: string): boolean => has(text, PRIVATE);
export const maySave = (text: string): boolean => has(text.toUpperCase(), SAVES);
