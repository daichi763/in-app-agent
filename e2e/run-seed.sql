-- 通しの確認（e2e/run.cjs）だけで使う: 代わりに操作できる手順（許可済み）と、案内だけの手順。
-- 「見るだけ」の export_reports、「最後に変わる」の create_notice、大切な操作なので代行の版がない delete_notice。
-- ほかの3つは確かめ用: tour は画面を移り、途中に利用者が押す段がある。preview は欄と欄の間にも押す段がある。
-- export_slow は、期間のおわりを入れると読み込みがある（loads）。
INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES
  ('shiftnote', 'reports.csv', 'reports', 'CSV を書き出すボタン', '', 'one', '{"role":"button","name":"CSV を書き出す"}'),
  ('shiftnote', 'notices.create', 'notices', 'お知らせを作るボタン', '', 'one', '{"role":"button","name":"お知らせを作る"}'),
  ('shiftnote', 'notices.delete', 'notices', '削除ボタン', '', 'scope', '{"role":"button","name":"削除"}');

INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, status_at, updated_at) VALUES
  ('shiftnote', 'export_reports', '日報を CSV で書き出す', '["日報を CSV で出したい"]',
   '[{"page":"reports","target":"reports.csv","say":"［CSV を書き出す］を押します","advance":"click"}]',
   '["reports"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0),
  ('shiftnote', 'export_slow', '読み込みを待って日報を書き出す', '["待って書き出したい"]',
   '[{"page":"reports","target":"reports.csv","say":"［CSV を書き出す］を押します","advance":"click"}]',
   '["reports"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0),
  ('shiftnote', 'create_notice', 'お知らせを作る', '["お知らせを出したい"]',
   '[{"page":"notices","target":"notices.create","say":"［お知らせを作る］を押します","advance":"click"}]',
   '["notices"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0),
  ('shiftnote', 'tour', 'お知らせの作り方を見て回る', '["見て回りたい"]',
   '[{"page":"notices","target":"notices.create","say":"［お知らせを作る］を押します","advance":"click"}]',
   '["notices"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0),
  ('shiftnote', 'preview', 'お知らせを見てから作る', '["見てから作りたい"]',
   '[{"page":"notices","target":"notices.create","say":"［お知らせを作る］を押します","advance":"click"}]',
   '["notices"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0),
  ('shiftnote', 'delete_notice', 'お知らせを削除する', '["お知らせを消したい"]',
   '[{"page":"notices","target":"notices.delete","say":"消したい行の［削除］を押します","advance":"click"}]',
   '["notices"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0);

INSERT INTO guide_runs (app_id, guide_id, steps, params, targets, effect, download, verified_version, allowed, updated_at) VALUES
  ('shiftnote', 'export_reports',
   '[{"page":"reports","target":"reports.from","say":"期間のはじめを入れます","do":"fill","param":"from"},{"page":"reports","target":"reports.to","say":"期間のおわりを入れます","do":"fill","param":"to"},{"page":"reports","target":"reports.dept","say":"部署を選びます","do":"select","param":"dept"},{"page":"reports","target":"reports.csv","say":"［CSV を書き出す］を押します","do":"click"}]',
   '[{"name":"from","label":"期間のはじめ","kind":"date","required":true,"ask":"いつからの日報にしますか？"},{"name":"to","label":"期間のおわり","kind":"date","required":true,"ask":"いつまでの日報にしますか？"},{"name":"dept","label":"部署","kind":"choice","required":false,"ask":"どの部署にしますか？"}]',
   '[{"id":"reports.from","page":"reports","label":"期間のはじめの欄","description":"","kind":"one","locator":{"role":"date","name":"期間のはじめ"}},{"id":"reports.to","page":"reports","label":"期間のおわりの欄","description":"","kind":"one","locator":{"role":"date","name":"期間のおわり"}},{"id":"reports.dept","page":"reports","label":"部署の欄","description":"","kind":"one","locator":{"role":"combobox","name":"部署"}},{"id":"reports.csv","page":"reports","label":"CSV を書き出すボタン","description":"","kind":"one","locator":{"role":"button","name":"CSV を書き出す"}}]',
   'view', 1, '2026-12-25.1', 1, 0),
  ('shiftnote', 'export_slow',
   '[{"page":"reports","target":"reports.from","say":"期間のはじめを入れます","do":"fill","param":"from"},{"page":"reports","target":"reports.to","say":"期間のおわりを入れます","do":"fill","param":"to","loads":1},{"page":"reports","target":"reports.csv","say":"［CSV を書き出す］を押します","do":"click"}]',
   '[{"name":"from","label":"期間のはじめ","kind":"date","required":true,"ask":"いつからの日報にしますか？"},{"name":"to","label":"期間のおわり","kind":"date","required":true,"ask":"いつまでの日報にしますか？"}]',
   '[{"id":"reports.from","page":"reports","label":"期間のはじめの欄","description":"","kind":"one","locator":{"role":"date","name":"期間のはじめ"}},{"id":"reports.to","page":"reports","label":"期間のおわりの欄","description":"","kind":"one","locator":{"role":"date","name":"期間のおわり"}},{"id":"reports.csv","page":"reports","label":"CSV を書き出すボタン","description":"","kind":"one","locator":{"role":"button","name":"CSV を書き出す"}}]',
   'view', 1, '2026-12-25.1', 1, 0),
  ('shiftnote', 'create_notice',
   '[{"page":"notices","target":"notices.create","say":"［お知らせを作る］を押します","do":"click"},{"page":"notices","target":"notices.title","say":"題名を入れます","do":"fill","param":"title"},{"page":"notices","target":"notices.body","say":"本文を入れます","do":"fill","param":"body"},{"page":"notices","target":"notices.save","say":"［保存する］を押します","do":"click"}]',
   '[{"name":"title","label":"題名","kind":"text","required":true,"ask":"お知らせの題名は何にしますか？"},{"name":"body","label":"本文","kind":"text","required":true,"ask":"本文に何を書きますか？","long":true}]',
   '[{"id":"notices.create","page":"notices","label":"お知らせを作るボタン","description":"","kind":"one","locator":{"role":"button","name":"お知らせを作る"}},{"id":"notices.title","page":"notices","label":"題名の欄","description":"","kind":"one","locator":{"role":"textbox","name":"題名"}},{"id":"notices.body","page":"notices","label":"本文の欄","description":"","kind":"one","locator":{"role":"textbox","name":"本文"}},{"id":"notices.save","page":"notices","label":"保存するボタン","description":"","kind":"one","locator":{"role":"button","name":"保存する"}}]',
   'change', 0, '2026-12-25.1', 1, 0),
  ('shiftnote', 'tour',
   '[{"page":"dashboard","target":"","say":"ダッシュボードの画面を開きます","do":"open"},{"page":"dashboard","target":"dashboard.notices","say":"［お知らせ］を押します","do":"click"},{"page":"notices","target":"notices.create","say":"［お知らせを作る］を押してください","do":"user"},{"page":"notices","target":"notices.title","say":"題名を入れます","do":"fill","param":"title"},{"page":"notices","target":"notices.close","say":"［閉じる］を押します","do":"click"}]',
   '[{"name":"title","label":"題名","kind":"text","required":true,"ask":"お知らせの題名は何にしますか？"}]',
   '[{"id":"dashboard.notices","page":"dashboard","label":"メニューのお知らせ","description":"","kind":"one","locator":{"role":"link","name":"お知らせ"}},{"id":"notices.create","page":"notices","label":"お知らせを作るボタン","description":"","kind":"one","locator":{"role":"button","name":"お知らせを作る"}},{"id":"notices.title","page":"notices","label":"題名の欄","description":"","kind":"one","locator":{"role":"textbox","name":"題名"}},{"id":"notices.close","page":"notices","label":"閉じるボタン","description":"","kind":"one","locator":{"role":"button","name":"閉じる"}}]',
   'view', 0, '2026-12-25.1', 1, 0),
  ('shiftnote', 'preview',
   '[{"page":"notices","target":"notices.create","say":"［お知らせを作る］を押します","do":"click"},{"page":"notices","target":"notices.title","say":"題名を入れます","do":"fill","param":"title"},{"page":"notices","target":"notices.preview","say":"［プレビュー］を押します","do":"click"},{"page":"notices","target":"notices.body","say":"本文を入れます","do":"fill","param":"body"},{"page":"notices","target":"notices.save","say":"［保存する］を押します","do":"click"}]',
   '[{"name":"title","label":"題名","kind":"text","required":true,"ask":"お知らせの題名は何にしますか？"},{"name":"body","label":"本文","kind":"text","required":true,"ask":"本文に何を書きますか？","long":true}]',
   '[{"id":"notices.create","page":"notices","label":"お知らせを作るボタン","description":"","kind":"one","locator":{"role":"button","name":"お知らせを作る"}},{"id":"notices.title","page":"notices","label":"題名の欄","description":"","kind":"one","locator":{"role":"textbox","name":"題名"}},{"id":"notices.preview","page":"notices","label":"プレビューボタン","description":"","kind":"one","locator":{"role":"button","name":"プレビュー"}},{"id":"notices.body","page":"notices","label":"本文の欄","description":"","kind":"one","locator":{"role":"textbox","name":"本文"}},{"id":"notices.save","page":"notices","label":"保存するボタン","description":"","kind":"one","locator":{"role":"button","name":"保存する"}}]',
   'change', 0, '2026-12-25.1', 1, 0);
