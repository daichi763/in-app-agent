-- 通しの確認だけで使う: 画面にない場所を指す手順（見つからなかったときの動きと、管理画面の編集を確かめる）。
INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES
  ('shiftnote', 'employees.missing', 'employees', 'ありもしない場所', '通しの確認用。画面にはない', 'one', '{"role":"button","name":"存在しないボタン"}')
ON CONFLICT (app_id, id) DO NOTHING;
INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, status_at, updated_at) VALUES
  ('shiftnote', 'missing_place', '見つからない場所の案内', '["架空の機能を試したい"]',
   '[{"page":"employees","target":"employees.missing","say":"ここを押します","advance":"click"}]',
   '["employees"]', NULL, 'approved', NULL, NULL, '2026-12-25.1', 0, 0)
ON CONFLICT (app_id, id) DO NOTHING;
