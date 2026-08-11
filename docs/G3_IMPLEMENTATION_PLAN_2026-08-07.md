# G3 PvP Closed Beta 実装計画（2026-08-07）

正本: `docs/ONLINE_IMPLEMENTATION_BACKLOG.md`（G3 exit条件、P3のOLG-300〜305）、
`docs/ONLINE_SERVICE_DESIGN_2026-07-29.md`（設計。§番号は本文で参照）。

前提: この計画を書いた時点でG1（8/12期限）は未完了、G2（8/26期限）も着手直後。
BACKLOG「12. 最初に着手する順」はP1→P2→P3の順を明記しており、
特にOLG-304（共通BPと同一ペア逓減）はG2のBP台帳（OLG-200系）に依存する。
このためG3は**設計とP2非依存部分の先行実装のみ今から進め、BP連携が要る箇所はG2完了待ちにする。**

## 1. G3で作るもの（exit条件のおさらい）

プレイヤーから見える完成条件（BACKLOG G3）:

1. 招待URLまたは6文字コードで非公開ルームへ入り、対戦、リロード復帰、結果/BP確定まで完走できる
2. 相手と観戦者に手札、山札順、所持個体ID（global `instance_id`）とhidden zoneの`battleCardId`が漏れず、
   同じ注文や報酬の再送でも二重取得が起きない。相手playerには公開zoneのtarget識別用`battleCardId`を
   見せるが、spectatorは別projectionで全`battleCardId`を省くかviewer-scoped aliasへ変換する
3. スマホ2台またはスマホ/PC間で、招待、Ready、対戦、切断復帰、再戦を実機確認できる

exitの一言まとめ:
**「招待URL/コードで部屋を作る→もう一人が入る→両者Ready→サーバー権威PvP→リロード復帰→結果/BP確定」を
2実機で完走し、相手/観戦者へ手札・山札・個体IDが一切漏れない。**

## 2. 事前調査で分かったこと（既存G1実装の再利用可否）

- **そのまま再利用できる**:
  - `MatchSeatId`/`MatchViewerSeat = 'player-1' | 'player-2'`（`protocol/src/index.ts`）は最初から2seat対称。
  - `match_seat_assignment`/`match_seat_token`/`match_battle_command`/`match_terminal_release`の各SQLiteテーブル
    （`matchDurableObject.ts`）は`CHECK (seat_id IN ('player-1','player-2'))`で既に2seat対応。
  - `playerProjectionFor`/`createPlayerBattleProjection`（OLG-124の隠蔽ロジック）はviewerSeatに応じて
    対称的に投影しており、PvPでも無改修で使える。
  - `seatToken.ts`（発行/検証）はseat数に依存しない汎用モジュール。
  - `SessionCoordinatorDO`の汎用match参照管理（`registerMatch`/`checkMatch`/`checkMatchMembership`）は
    matchId単位で複数タブ登録（OLG-114）を最初から想定しており再利用可能。
- **NPC専用の前提を外す必要がある（変更が要る）**:
  - `match_battle_lifecycle`テーブルが`CHECK (seat_id = 'player-1')`固定＋単一account_id/session_id列。
    2人分のlifecycleを持てるスキーマへ変更が必要（DB migration）。
  - `assignSeatExclusive`が`seatId !== 'player-1'`を常に`conflict`にしている（player-2割当がデッドコード）。
  - `identifyMatchCommandPayload(command, 'player-1')`が常にplayer-1決め打ち。actingPlayerに応じた可変化が必要。
  - `EngineBattleAdapter`の`pumpNpcIntoAuthoritativeState`（NPCの手を同一リクエスト内で自動消化）は
    PvPでは使わない。両者とも実コマンドで手番を進める経路を新設する。
  - 終局処理（放棄=NPC勝ち固定）を「離脱していない側のseatが勝ち」へ一般化する。
- **クロスセッション調整の仕組みが存在しない（新規実装の中心）**:
  `SessionCoordinatorDO`はセッション単位スコープで、2つの別アカウント/セッションが
  同じmatchIdへ合意する仕組みが無い。招待ルームを扱う新設DO（RoomCoordinatorDO）が要る。
- **UIは招待/開始フローがまだ存在しない**: `web/src`にはNPC戦もPvP戦も「試合を開始するボタン」の実装が無く
  （現状あるのは復帰フローのみ: `useMatchRecovery`/`recoveryMachine`/`matchTransport`）、
  ルーム作成/参加UIと合わせて新規に作る。

## 3. 実装順（依存関係つき）

### Step A: RoomCoordinatorDO土台（OLG-300）

- `protocol/src/index.ts`にroom関連の型を新設: room作成/参加/ready要求・応答、エラーコード
  （`ROOM_NOT_FOUND`/`ROOM_FULL`/`ROOM_EXPIRED`/`ROOM_ALREADY_JOINED`等）。
- 新設DO `RoomCoordinatorDO`（room code単位でスコープ）:
  - room作成: 作成者principalを登録し、`scripts/invites.mjs`のアルファベット/長さ（I/L/O/0/1除く31文字・6桁）を
    流用した衝突検査付きコード発行、matchId/seed予約は`SessionCoordinatorDO.reserveNpcMatch`の
    「原子的予約→冪等な再読み出し」パターンを踏襲する。ただし受理条件はβ招待（生涯1回等）と異なるため、
    `checkRedemption`/`applyRedemption`はそのまま使わず新規に書く。
  - 2人目のjoin: コード検証、満室判定、参加者principal登録。
  - 両者Ready状態の管理。Ready揃った時点でMatchDOへの`startPvpBattle`トリガー。
  - 未参加/未Readyのタイムアウトと解放（片方が来ない場合）。
- HTTPエンドポイント新設（`server/src/http/roomAccessController.ts`、`matchAccessController.ts`と同じ形）:
  `POST /rooms`（作成）、`POST /rooms/:code/join`（参加）、`POST /rooms/:code/ready`（準備完了）、
  `GET /rooms/:code`（状態確認・再読み込み用）。
- `server/wrangler.jsonc`へ`ROOM_COORDINATOR_DO`バインディングを追加。
- 単体テスト: コード衝突再試行、満室拒否、二重join拒否、Ready揃い時のmatch予約が一度きりであること。

### Step B: MatchDOのPvP core化（OLG-301）

- DB migration: `match_battle_lifecycle`の`CHECK (seat_id = 'player-1')`を撤廃し、
  player-2用のaccount_id/session_id/session_version相当を持てるスキーマへ変更
  （seat別の行に分けるか、列を2組持つかは着手時に既存の行ロック/再検査ロジックとの整合で決める）。
- `assignSeatExclusive`のplayer-2拒否を撤廃し、両seat割当を許可。
- `startPvpBattle`を新設: `startNpcBattle`と同じ「予約→SQLite初期化→エンジン起動」の形を踏襲しつつ、
  両プレイヤーのデッキ入力を受け取り、`pumpNpcIntoAuthoritativeState`を経由しない
  「両者とも実コマンド待ち」の新adapter経路を`engineBattleAdapter.ts`に追加する。
- `identifyMatchCommandPayload`をactingPlayerに応じた可変seatへ変更。
- 終局処理の一般化: 放棄/timeout時に「離脱していない側のseatが勝ち」（NPC戦は従来通りNPC固定のまま両立させる）。
- 両seat対応のabandon terminal schema（BACKLOG記載のOLG-301スコープそのもの）をここで固定する。
- 既存のNPC戦経路（`startNpcBattle`等）は無改修のまま残し、新経路は別関数として追加する
  （タブ1のNPC戦実装・G1のexit検証を壊さない）。

### Step C: 秘匿情報の実機再検査（OLG-302）

- 2 seat / 2端末で`playerProjectionFor`の投影を再生成し、同一viewer用frameが相手へ流れないことを実機で確認。
- 相手playerへは公開zoneのtarget識別用`battleCardId`を見せ、山札順・手札・非公開zoneの`instance_id`は
  一切含まれないことをE2Eで固定する。
- 改変したcommand・古いrevision・match未参加者の直接API要求を拒否するテストをPvP向けに追加
  （G1のE2E拒否テストと同じ形をPvPのplayer-2側にも適用）。

### Step D: clock/reconnect/複数タブ（OLG-303）

- 設計§4.3のclock preset（標準/ゆっくり）をMatchDOへ実装。時間切れの挙動は既存のバトルターン時間制限設計
  （631b0aeで完了済みの設計）に従う。
- reconnect: OLG-126/133のreload復帰フローをPvPのplayer-2にも適用（`useMatchRecovery`/`recoveryMachine`は
  seatに依存しない作りのはずなので、まず現状のまま2 seat目でも動くか検証してから必要分だけ拡張する）。
- 複数タブ: OLG-114の操作権1タブ制御をplayer-2側にも同様に適用する。

**2026-08-11更新**: 2つ進めた。
1. clock判定ロジックを`server/src/match/pvpClock.ts`として純粋関数で先行実装済み（18 tests、
   標準/ゆっくりpreset・チェスクロック・再接続猶予90s・大きな時間切れの連続/合計判定）。
   MatchDurableObjectのcommand処理経路・自動処理タイマー・終局処理への実配線は未着手のまま
   （次段。下記の残課題と合わせて着手するとよい）。
2. OLG-302で既知の残課題として明記されていた`captureLifecycleAuthenticatedSockets`/
   `deliverLifecycleTerminalProjection`（cancel/abandon直後のterminal push経路）のplayer-2欠落を
   修正した。両メソッドをseat別に対応させ、terminal projectionをseatごとに個別に組み立てて
   配信するよう改修（1つのprojectionを全recipientへ配信していた旧実装のまま両seat分を集めると、
   `deliverMatchProjection`のseat検査でfail closedし両seatとも意図せずMATCH_UNAVAILABLEで
   切断される不具合があった）。回帰テスト
   （`server/test/matchDurableObject.test.ts`「OLG-303: PvP終端(abandon)のterminal pushは
   seat別に配信され...」）を追加し、修正前のコードで実際にタイムアウト（両者とも終端pushを
   受け取れない）することを確認済み。npm test全緑（server414/protocol18/engine230/web77/admin47）。
   **残り**: pvpClock.tsのMatchDO配線（本Step Dの本題）、reconnect/複数タブのPvP player-2側での
   実機検証。次にOLG-303へ着手する人はここから続ける。

**2026-08-11更新その2**: 本Step Dの本題だったpvpClock.tsのMatchDO配線を実装した。
- 規則1（チェスクロック）: command受理経路（`applyNpcBattleCommandExclusive`）で、actingSeatが
  ちょうどpvp-clockの意思決定者かつ現在のphaseがdecision_kindと一致する時だけ評価する
  （stale decision値・手番違いは評価せずfail open、既存のBATTLE_NOT_ACTING_PLAYER_TURN経路へ
  委ねる）。budget残0ならcommandを適用せず即TIMEOUT敗北（`terminatePvpForTimeout`、
  abandonNpcBattleと同じ'abandoned'終端パターンをreason='timeout'で再利用、OLG-404の
  レート反映もkind判定だけなので自動的に対象になる）。
- 自動処理（pass/skipTurnStart/endPlay）: `do_deadline`にdeadline_kind='pvp-clock'を追加し、
  alarm()から`processPvpClockDeadline`を呼ぶ。合成actionは`prepareActorAction`を通し、
  client commandと同じ経路（`persistAcceptedCommandResult`）ではなく専用の軽量経路
  `commitPvpAutoStep`でcommit する（command ledger/command_count/rejection_countには一切
  触れない設計。ただし`match_battle_step`のCHECK制約でsource='human'の行は必ずcommand_idが
  必要なため、matchId+revisionから決定論的に導出した合成IDを持たせる）。大きな時間切れの
  連続2回/合計3回に達したら、auto step適用直後に改めてterminatePvpForTimeoutで終端する。
- 意思決定フェーズの対応: guard→'guard'、choice→'turnStartSkill'、play→'play'。chargeフェーズ
  （設計11.5の「必須チャージの自動処理」）は対象外のままdeadlineだけ消え、budget/streakの
  数値は`writePvpClockBudgetOnly`で失われずに引き継がれる。
- ルームの「ゆっくり」preset選択UIが未実装のため、全PvPを標準preset固定で起動する
  （Step G待ち。配線自体はpresetを引数化すればそのまま使える形）。
- npm test全緑（server418/protocol18/engine230/web77/admin47）。新規4 tests
  （初期化・規則1のTIMEOUT敗北・自動処理・自動処理の連続2回によるTIMEOUT敗北）。
- **残り**: reconnect（規則2、切断猶予90秒）は未配線。理由: 現状のwebSocketClose/webSocketMessage
  にはOLG-114の複数タブ制御はあるが「そのseatの全socketが切断された」を検出する仕組みが
  無く、これを作るのは別スライスにした。ただし規則1（チェスクロック）は切断の有無に関係なく
  動くため、完全切断した相手もいずれ通常のチェスクロック（最大8分）で必ず終局する
  （規則2はこれを90秒へ短縮するだけの改善）。複数タブのPvP player-2側実機検証も未着手のまま。

**2026-08-11更新その3**: G5milestoneがtasks.jsonへ割り当てられたがG2〜G4未完了で着手不可
（既定の判断、memory記録通り。前例: commit b7d5418と同じ振替パターン）のため、Step D最後の
残課題だった規則2（切断猶予90秒）の配線を完了した。
- `pvp_clock`テーブルへ`p1_disconnected_at_ms`/`p2_disconnected_at_ms`（NULL=接続中）を追加。
  `pvpClock.ts`の`applyDisconnect`/`applyReconnect`は既に純粋関数として存在していたため
  （前回スライスで先行実装済み）、`parsePvpClockRow`のハードコード`null`をやめて実列を読むだけで
  評価ロジック（`evaluateDecision`のisPastDisconnectGrace分岐）はそのまま動いた。
- `webSocketClose`/`webSocketError`: 認証済みsocketの切断を検知し、同一seatの他のtab
  （複数タブ、OLG-114）が1本でも残っていれば何もしない。全滅していれば`applyDisconnect`を
  適用し、そのseatが現在の意思決定者ならdeadlineを`pvpClockDeadlineAtMs`
  （通常のdecision/budget締切と「切断時刻+猶予」の早い方）で前倒しする。
- 再接続: `webSocketMessage`の認証完了経路（`socket.serializeAttachment(authenticated)`後）で
  `applyReconnect`を適用し、猶予中なら解除して規則1へ戻す。
- 新規4 tests（切断でのDB記録、複数タブでの非発火、再接続でのクリア、猶予切れ時に通常の
  60秒を待たず即座に自動処理されることの回帰確認）。npm test全緑
  （server422/protocol19/engine230/web77）。
- **残り**: 複数タブのPvP player-2側実機検証（Step Dの最後の項目）。ルームの「ゆっくり」preset
  選択UIも引き続きStep G待ち。

### Step E: 共通BPと同一ペア逓減（OLG-304）— **G2のBP台帳完了待ち**

- G2のownership/BP ledger（OLG-200系）が固まるまで着手しない。依存が解けたら、
  設計§20「途中離脱最低保証: ルーム以外で残された側へ最低18 BP」の「以外」に該当する
  ルーム離脱時の扱いと、同一ペア連戦の逓減（BOT/RMT対策、設計21章High risk）を実装する。

### Step F: 招待観戦（OLG-305）

- player projectionをredact流用せず、`battleCardId`を含む全hidden情報を省く別`SpectatorProjection`を新設。
- 招待URLからの観戦参加導線（room作成者が観戦者向けリンクを発行）。

### Step G: Web UI

- ルーム作成/参加のUI（招待URL生成・6文字コード入力・Ready操作）を新設。
- `matchTransport.ts`へroom API呼び出しを追加。
- 現状「試合を開始するボタン」自体が無いため、NPC戦開始UIと共通化できる部分（deck選択→開始ボタン）は
  ここで一緒に整理する（G1側のNPC戦開始UIが先に必要になった場合はタブ間で調整）。

## 4. 未決事項（着手前に固定する）

- ~~`match_battle_lifecycle`のスキーマ変更方針: seat別に行を分けるか、列を2組持つか。~~
  **決定済み（OLG-301着手時）: 列を2組持つ方式**。理由: `requireBattleLifecycle`
  （`match_battle_lifecycle`の所有者検査、コマンド送信・受信・放棄など10箇所以上から呼ばれる）や
  `battleLifecycleRow`/`hydrateBattlePersistence`など、既存コードは`lifecycle_key = 1`の単一行を
  前提に書かれている。行を分ける方式だとこれら全呼び出し元をseat条件つきクエリへ書き換える必要があり
  影響範囲が全ファイル（約5000行）に及ぶ。列を2組持つ方式なら、
  - `match_kind TEXT DEFAULT 'npc'` + `account_id_p2`/`session_id_p2`/`session_version_p2`/
    `assignment_version_p2`を追加するだけで、既存のNPC専用INSERT文（列を明示している）は無改修のまま
    `match_kind='npc'`として動き続ける。
  - `samePrincipal`/`requireBattleLifecycle`に**既定値'player-1'のoptional第3引数`seatId`**を追加し、
    既存の呼び出し（引数2つ）は挙動を一切変えずに済む。新設するPvP経路だけが`seatId: 'player-2'`を
    明示的に渡す。
  - `assignSeatExclusive`のplayer-2拒否も、この`samePrincipal(..., seatId)`の一致判定に一本化されて
    自然に解消する（`match_kind !== 'pvp'`な行はplayer-2側が機械的に不一致になるため、NPC戦の
    既存拒否挙動はそのまま）。
  この基盤部分をOLG-301の最初のスライスとして実装済み（migration・samePrincipal/requireBattleLifecycle/
  assignSeatExclusiveの拡張、server/test/matchDurableObject.test.ts に検証テスト追加、
  npm test/typecheck全緑）。
  続くスライスとして`startPvpBattle`/`startPvpBattleExclusive`（`EngineBattleAdapter.createPvp`による
  両者実コマンド待ちの起動経路）、`identifyMatchCommandPayload`呼び出し元のactingPlayer対応
  （`resolveActingSeat`でprincipalからseatを解決し、command記録・受理/拒否ともseat別に扱う）、
  終局処理の一般化（`abandonNpcBattle`/`prepareBattleTerminal`/`writeBattleTerminal`/
  `hydrateBattlePersistenceExact`をmatch_kind別に分岐し、PvPは離脱していない側のseatが勝ち、
  NPC戦はNPC固定勝ちのまま無改修）も実装済み（npm test/typecheck全緑、境界テスト追加）。
  **残り**: RoomCoordinatorDOからの実際の呼び出し配線（OLG-300とOLG-301の結線。今回は型/メソッド
  追加までで配線は次スライス）。
- RoomCoordinatorDOのroom code衝突時リトライ回数・有効期限（β招待コードと桁数/文字種は共通化するが
  受理条件・TTLは別に決める）。
- clock presetの具体秒数（設計§4.3を参照して固定する）。

## 5. この計画の位置づけ

G1（8/12）・G2（8/26）が最優先のため、Step A（OLG-300: RoomCoordinatorDO土台）は
既存のMatchDO/SessionCoordinatorDOに変更を加えない独立実装なので先行着手してよい。
Step B以降（MatchDOのPvP core化）はG1のNPC戦実装（タブ1が触っている可能性がある）と
同じファイルを触るため、着手前に`git status`とタスク一覧で衝突が無いか確認すること。
