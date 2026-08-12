# OLG-105: production 昇格 workflow（stg-play.racc.games → play.racc.games）

設計 [ONLINE_SERVICE_DESIGN §10.6](./ONLINE_SERVICE_DESIGN_2026-07-29.md#106-開発検証本番環境) と
[G1計画 Step F](./G1_IMPLEMENTATION_PLAN_2026-07-31.md) に対応。受け入れ条件は
「developmentで検証した同一artifactがstaging→productionへ昇格できる」（OLG-105行）。
development環境の資源作成は [OLG-103](./OLG-103_DEVELOPMENT_ENVIRONMENT.md) を参照（本ドキュメントは
development自体は前提として完了済み・staging/productionの追加分のみ扱う）。

## すでに終えたこと（コード側、この作業だけで完結する）

- `server/wrangler.jsonc`へ`env.staging`（`stg-play.racc.games`）・`env.production`
  （`play.racc.games`）を追加。development同様、Custom Domain route宣言・全6 Durable
  Object binding・Workers Static Assets bindingを含む
- `.github/workflows/deploy-development.yml`の最終stepで、検証済みの`web/dist`を
  `actions/upload-artifact`で`web-dist-<commit sha>`として保存するよう変更（30日保持）
- `.github/workflows/promote.yml`（`workflow_dispatch`、入力は`sha`と`run_id`）:
  developmentで保存したartifactを`actions/download-artifact`で取得し、**再ビルドせず**
  `wrangler deploy --env staging`→staging smoke→`wrangler deploy --env production`→
  production smokeの順で昇格する。developmentで見た画面と違うbuildが本番に出て行く事故を防ぐ
- `scripts/smoke-staging.mjs` / `scripts/smoke-production.mjs`（`scripts/smoke-development.mjs`と
  同型、`/health`のenvironment markerとSPA配信を確認）。単体テスト
  （`scripts/smoke-staging.test.mjs` / `scripts/smoke-production.test.mjs`）はmocked fetchで完結し
  実資源なしで通る
- `SUPABASE_URL`は各env共`https://REPLACE-WITH-{STAGING,PRODUCTION}-SUPABASE-PROJECT.supabase.co`の
  プレースホルダ（実project作成後に書き換える）

## 社長の手番が必要なこと（Cloudflare/GitHubアカウント操作）

OLG-103と同じ理由（アカウント所有者の操作）で、fine-grainedなAPIトークンでも代行できません。
staging・production 2環境分、OLG-103の手順3点セット（Custom Domain・API Token・GitHub
Environment secrets）に加えてproduction用のreviewer保護が要ります。

1. **Custom Domain**: Cloudflare Dashboard → Workers & Pages → `bravers-duel-server` →
   Settings → Domains & Routes へ、`stg-play.racc.games`と`play.racc.games`をそれぞれ
   Custom Domainとして追加する
2. **API Token**: OLG-103と同じ「Edit Cloudflare Workers」テンプレートから、対象を
   `bravers-duel-server`のWorker + 該当domainのDNS編集権限に絞ったfine-grained tokenを
   staging用・production用で1本ずつ発行する（development用と使い回さない）
3. **GitHub Actions Environment**: このrepoのSettings → Environments →
   `staging`と`production`をそれぞれ作成し、secrets `CLOUDFLARE_API_TOKEN`
   （手順2のトークン）・`CLOUDFLARE_ACCOUNT_ID`を登録する
4. **production環境の必須reviewer保護**（ここがOLG-103には無い追加分）: Settings →
   Environments → `production` → Deployment protection rules →
   Required reviewers に社長のGitHubアカウントを追加する。これにより`promote.yml`の
   `promote-production` jobはstaging成功後、社長の承認待ちで一時停止する
5. **Supabase project**: staging用・production用でそれぞれ新規project
   （名称例: `bravers-duel-staging` / `bravers-duel-production`）を作成し、
   `server/migrations/`を適用する。`Project URL`・`publishable key`・`secret key`を控える

## 準備が終わったら（こちら側で完了させる作業）

1. `server/wrangler.jsonc`の`SUPABASE_URL`プレースホルダをそれぞれの実project URLへ更新
2. `wrangler secret put SUPABASE_AUTH_KEY --env staging`ほか3本をstaging・production両方に
   （値はローカルの手元でのみ入力しコミット・ログに残さない）
3. developmentへ`workflow_dispatch`でdeploy済みのcommit（`deploy-development.yml`が緑だった
   run）の`sha`と`run_id`を控え、`promote.yml`を`workflow_dispatch`で実行する
4. `promote-staging` job緑・`npm run smoke:staging`緑を確認する
5. `promote-production` jobが社長の承認待ちで止まっていることを確認し、承認する
6. `npm run smoke:production`が緑になればOLG-105完了。tasks.jsonを更新する
