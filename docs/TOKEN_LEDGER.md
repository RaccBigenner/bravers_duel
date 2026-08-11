# GitHubトークン運用台帳

このプロジェクトが使うGitHub fine-grained PAT（個人アクセストークン）3本の
現在値・revoke履歴・復旧手順をここにまとめる。詳しい発行手順・保管先の理由は
[`CARD_MASTER_MOBILE.md`の「運用で注意する3つのGitHubトークン」](CARD_MASTER_MOBILE.md#運用で注意する3つのgithubトークン)
にある。ここは「今どうなっているか」を見る台帳、あちらは「どうやるか」の手順書という役割分担。

## 現在有効なトークン（2026-08-11時点）

| Secret名 | 置き場所 | 対象と最小権限 | 発行日 | 有効期限 | Resource owner |
| --- | --- | --- | --- | --- | --- |
| `GITHUB_PRIVATE_TOKEN` | Cloudflare Pages Secret（`bravers-admin`） | `bravers_duel_wip`のみ: Contents read/write、Actions read/write、他は全てNo access | 2026-08-08ごろ | 2026-11-08 | `RaccBigenner` |
| `GITHUB_PUBLIC_TOKEN` | Cloudflare Pages Secret（`bravers-admin`） | `bravers_duel`のみ: Contents read-only、他は全てNo access | 2026-08-08ごろ | 2026-11-08 | `RaccBigenner` |
| `PUBLIC_PUBLISH_TOKEN` | 非公開リポ`bravers_duel_wip`のActions secret | `bravers_duel`のみ: Contents read/write、他は全てNo access | 2026-07-29 | 2026-10-27 | `RaccBigenner` |

次回ローテーション目安: 2026年11月上旬（`GITHUB_PRIVATE_TOKEN`/`GITHUB_PUBLIC_TOKEN`）、
2026年10月下旬（`PUBLIC_PUBLISH_TOKEN`）。90日サイクル。

設定状況の確認コマンド:
- Cloudflare側: `cd admin && npm run secrets:list`
- 非公開リポ側: `gh secret list --repo RaccBigenner/bravers_duel_wip`

## revoke履歴

### 2026-08-11: 旧`GITHUB_TOKEN`（fine-grained PAT名`bravers-admin`）をrevoke

- **対象**: GitHub fine-grained PAT、GitHub上の表示名`bravers-admin`
  （Cloudflare Pages Secret名は`GITHUB_TOKEN`）。
  発行日2026-07-25・有効期限2026-08-24、`RaccBigenner/bravers_duel`と
  `RaccBigenner/bravers_duel_wip`の**両リポへのwrite権限を1本に持つ旧単一トークン方式**の名残。
  上記の新3本体制（private/public/publishを分離）が既に稼働していたため不要になっていた。
- **確認した前提**: revoke前に`npm run secrets:list`で`GITHUB_PRIVATE_TOKEN`/`GITHUB_PUBLIC_TOKEN`が、
  `gh secret list --repo RaccBigenner/bravers_duel_wip`で`PUBLIC_PUBLISH_TOKEN`がそれぞれ
  設定済みであることを確認。`admin/functions/_github.ts`など本体コードが`GITHUB_TOKEN`を
  参照していないことも`grep`で確認済み（新2本体制のコードは元々`GITHUB_TOKEN`を見ない）。
- **実施した操作**:
  1. GitHub側: 作業用Chrome（RaccBigennerでログイン済み）から
     `https://github.com/settings/personal-access-tokens/17442471`
     （`bravers-admin`トークンの詳細ページ）を開き、Delete → confirmダイアログで
     「I understand, delete this token」を選択してrevoke。画面上部に
     "Deleted personal access token" のバナーが出たことで完了を確認し、
     一覧からも消えたことを確認した。
  2. Cloudflare側: `cd admin && npx wrangler pages secret delete GITHUB_TOKEN --project-name bravers-admin`
     で、無効化された旧トークンの値を保持していたSecretも削除（`secrets:list`で
     `GITHUB_TOKEN`が消え、`GITHUB_PRIVATE_TOKEN`/`GITHUB_PUBLIC_TOKEN`のみ残ることを確認）。
- **影響**: 新3本体制は元々稼働済みだったため、公開パイプライン・管理画面の動作に影響なし。
  再デプロイは不要（`GITHUB_TOKEN`という変数自体をコードが参照していないため）。

## 復旧手順（トークン切れ・紛失・漏えい時）

いずれの場合も**WIPデータを推測で削除しない**。同じ最小権限のトークンへ差し替えるだけで復旧する。

1. GitHub → Settings → Developer settings → Fine-grained tokens で、
   上表と同じ対象リポ・権限・90日期限を指定して該当分を発行し直す
   （3本まとめてではなく1本ずつ「発行→即コピー→即貼り付け→書き込み成功確認」。
   値は生成直後の1画面にしか出ない。手順の詳細は
   `CARD_MASTER_MOBILE.md`の「表示は一度きり：発行してから貼り付けるまでの手順」）
2. 保管先へ書き込む
   - `GITHUB_PRIVATE_TOKEN` → `cd admin && npm run secrets:set:private`
   - `GITHUB_PUBLIC_TOKEN` → `cd admin && npm run secrets:set:public`
   - `PUBLIC_PUBLISH_TOKEN` → 非公開リポ`bravers_duel_wip`のSettings → Secrets and
     variables → Actions（`gh secret set PUBLIC_PUBLISH_TOKEN --repo RaccBigenner/bravers_duel_wip`でも可）
3. `GITHUB_PRIVATE_TOKEN`/`GITHUB_PUBLIC_TOKEN`を差し替えた場合のみ、
   管理画面を再デプロイする（`PUBLIC_PUBLISH_TOKEN`はActions側なので再デプロイ不要）:
   ```
   cd admin
   npm run deploy:prod
   npm run deploy:verify   # 先頭行がProduction/mainになっているか確認
   ```
4. `cd admin && npm run secrets:list`（Cloudflare側）または
   `gh secret list --repo RaccBigenner/bravers_duel_wip`（非公開リポ側）で
   新しい値が反映されたことを確認する
5. 漏えいが疑われる場合は、差し替えの前に**まずGitHub側で該当トークンをrevoke**してから
   新トークンを発行する（今回の`bravers-admin`revokeと同じ手順:
   `https://github.com/settings/tokens?type=beta`から対象を開きDelete →
   「I understand, delete this token」）

## セキュリティメモ

- 期限切れ・不要になった旧トークンは「Cloudflare/GitHub Actionsのsecretを消すだけ」では
  不十分。**GitHub側の該当PATそのものをrevoke**しないと、値を知っている第三者からは
  依然として有効なままなので、両方セットで実施する（今回の教訓）。
- fine-grained PATのrevokeにはAPI/CLIが無く、GitHub Web UIでの操作が必須
  （`gh` CLIやREST APIで自分のPATを一覧・削除する手段は提供されていない）。
