# OLG-103: development bindings（dev-play.racc.games）

設計 [ONLINE_SERVICE_DESIGN §10.6](./ONLINE_SERVICE_DESIGN_2026-07-29.md#106-開発検証本番環境) と
[G1計画 Step F](./G1_IMPLEMENTATION_PLAN_2026-07-31.md) に対応。development環境は
`dev-play.racc.games`一つのoriginでAPI/WebSocket/静的Webを配信する（CORSを作らない設計。
`server/src/http/authRequest.ts`がexact Origin一致を要求するため、web/adminを別domainへ置くと
そもそもリクエストが通らない）。

## すでに終えたこと（コード側、この作業だけで完結する）

- `server/wrangler.jsonc`に`env.development`を追加。`APP_ENV=development`、
  `APP_ORIGIN=https://dev-play.racc.games`、Cloudflare Custom Domain routeの宣言、
  現行の全6 Durable Object binding（MatchDO/SessionCoordinatorDO/RoomCoordinatorDO/
  DuelSpaceDO/QueueDO/ServiceStatusDO）、Workers Static Assets binding
  （`../web/dist`をWorkerと同一originで配信、`/health` `/auth/*` `/matches/*`だけ
  Workerへ、それ以外は静的ファイル→SPA fallback）
- `npx wrangler deploy --dry-run --env development`で設定の妥当性を確認済み（2026-08-11再確認、
  Cloudflare上の実resourceが無い状態でもconfigとしては正しい。244ファイル/1.38MiBのasset uploadが
  計算できるところまで通る）
- `.github/workflows/deploy-development.yml`（今は`workflow_dispatch`のみ。
  資源が揃うまでpush自動発火はしない）
- `scripts/smoke-development.mjs`（`/health`のenvironment markerとDurable Object疎通、
  `/`が同一originのSPA shellを返すことを確認するsmoke。deploy workflowの最終stepで実行）
- `SUPABASE_URL`は`https://REPLACE-WITH-DEV-SUPABASE-PROJECT.supabase.co`のプレースホルダ
  （実project作成後に書き換える）

## 社長の手番が必要なこと（Cloudflareアカウント操作）

以下はfine-grainedなAPIトークンやアカウント権限でも代行できない、アカウント所有者の操作です。

1. **Cloudflareゾーン**: `racc.games`がCloudflareでDNS管理されていることを確認する
   （されていなければゾーン追加とネームサーバー切替が要る）
2. **Custom Domain**: Cloudflare Dashboard → Workers & Pages → `bravers-duel-server`
   （初回deploy後に自動生成される）→ Settings → Domains & Routes →
   `dev-play.racc.games`をCustom Domainとして追加（`wrangler deploy --env development`が
   route宣言を送るが、DNS zoneの所有確認だけはdashboard側で一度承認が要ることがある）
3. **API Token発行**: My Profile → API Tokens → 「Edit Cloudflare Workers」テンプレートから、
   対象を`bravers-duel-server`のWorker + `dev-play.racc.games`のDNS編集権限に絞ったfine-grained
   tokenを1本発行する
4. **GitHub Actions Environment**: このrepoのSettings → Environments →
   `development`を作成し、secrets `CLOUDFLARE_API_TOKEN`（手順3のトークン）・
   `CLOUDFLARE_ACCOUNT_ID`（Cloudflare Dashboard右下に表示）を登録する
5. **Supabase dev project**: [supabase.com](https://supabase.com)で新規project
   （名称例: `bravers-duel-development`）を作成し、`server/migrations/`を適用する。
   `Project URL`・`publishable key`・`secret key`を控える（③④と同様、こちらはracc側の
   アカウントでの新規作成が必要）

## 準備が終わったら（こちら側で完了させる作業）

1. `server/wrangler.jsonc`の`SUPABASE_URL`プレースホルダをSupabase dev projectの実URLへ更新
2. `wrangler secret put SUPABASE_AUTH_KEY --env development`ほか3本
   （`SUPABASE_SECRET_KEY` `SESSION_HMAC_KEYS` `SESSION_ENCRYPTION_KEYS`、値はローカルの手元でのみ入力し
   コミット・ログに残さない）
3. `workflow_dispatch`でdeploy-development.ymlを実行し、`npm run smoke:development`が緑になることを確認
4. 緑を確認できたらtasks.jsonのOLG-103完了条件（「development環境でE2E一式が通る」）を満たしたと
   みなし、OLG-128の攻撃シナリオE2Eをこのoriginに対しても回す
