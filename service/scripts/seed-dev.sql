-- 開発用: シフトノートのモック（http://localhost:5173）を登録する。何度流しても同じ結果になる。
INSERT INTO apps (app_id, base_url, origin, secret_name)
VALUES ('shiftnote', 'http://localhost:5173', 'http://localhost:5173', 'APP_SECRET_SHIFTNOTE')
ON CONFLICT (app_id) DO UPDATE SET base_url = excluded.base_url, origin = excluded.origin, secret_name = excluded.secret_name;
