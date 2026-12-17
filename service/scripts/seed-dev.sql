-- 開発用: シフトノートのモック（http://localhost:5173）を登録する。何度流しても同じ結果になる。
INSERT INTO apps (app_id, base_url, origin, secret_name)
VALUES ('shiftnote', 'http://localhost:5173', 'http://localhost:5173', 'APP_SECRET_SHIFTNOTE')
ON CONFLICT (app_id) DO UPDATE SET base_url = excluded.base_url, origin = excluded.origin, secret_name = excluded.secret_name;

-- 開発用: デモアプリの画面の場所と案内の手順（手で書いたもの。学習は次の計画）。
-- 管理画面での変更を上書きしないよう、すでにあれば入れない。
INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES
  ('shiftnote', 'attendance.approve', 'attendance', '承認ボタン', '打刻修正の申請の行にある承認ボタン', 'scope', '{"role":"button","name":"承認","near":"打刻修正"}'),
  ('shiftnote', 'attendance.list', 'attendance', '申請の一覧', '打刻修正の申請の表', 'one', '{"css":"#view table","near":"打刻修正"}'),
  ('shiftnote', 'shifts.contact', 'shifts', '候補者に連絡ボタン', '欠員のあるシフト枠の行にある連絡ボタン', 'scope', '{"role":"button","name":"候補者に連絡"}'),
  ('shiftnote', 'reports.remind', 'reports', 'リマインドボタン', '日報が未提出の人の行にあるリマインドボタン', 'scope', '{"role":"button","name":"リマインド"}'),
  ('shiftnote', 'employees.search', 'employees', '従業員の検索欄', '従業員の一覧の上にある検索欄', 'one', '{"role":"textbox","name":"従業員を検索"}')
ON CONFLICT (app_id, id) DO NOTHING;

INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, status_at, updated_at) VALUES
  ('shiftnote', 'approve_corrections', '打刻修正を承認する', '["打刻の申請を通したい","打刻修正の承認のしかた"]',
   '[{"page":"attendance","target":"attendance.approve","say":"承認したい行の［承認］を押します","advance":"click"},{"page":"attendance","target":"attendance.list","say":"状態が「承認済み」になれば完了です","advance":"next"}]',
   '["attendance"]', 'approve_time_corrections', 'approved', NULL, NULL, '2026-12-17.1', 0, 0),
  ('shiftnote', 'contact_candidates', '欠員を候補者に連絡する', '["シフトの穴を埋めたい","欠員の連絡のしかた"]',
   '[{"page":"shifts","target":"shifts.contact","say":"欠員のある枠の［候補者に連絡］を押します","advance":"click"}]',
   '["shifts"]', 'contact_shift_candidates', 'approved', NULL, NULL, '2026-12-17.1', 0, 0),
  ('shiftnote', 'send_reminder', '日報のリマインドを送る', '["日報を催促したい","未提出の人に知らせたい"]',
   '[{"page":"reports","target":"reports.remind","say":"未提出の人の行の［リマインド］を押します","advance":"click"}]',
   '["reports"]', 'send_report_reminders', 'approved', NULL, NULL, '2026-12-17.1', 0, 0),
  ('shiftnote', 'search_employee', '従業員を探す', '["従業員を検索したい","スタッフを見つけたい"]',
   '[{"page":"employees","target":"employees.search","say":"ここに名前を入れると絞り込めます","advance":"next"}]',
   '["employees"]', NULL, 'approved', NULL, NULL, '2026-12-17.1', 0, 0)
ON CONFLICT (app_id, id) DO NOTHING;

-- デモの学習用アカウント（モックに組み込みの「学習用」の会社）。管理画面で変えたら、それを残す。
INSERT INTO learn_accounts (app_id, login_url, tenant_id, user_id, updated_at)
VALUES ('shiftnote', 'http://localhost:5173/login', 'learn', 'learner', 0)
ON CONFLICT (app_id) DO NOTHING;
