import { sampleArchetypeDecks, type DeckList, type NamedDeck } from '@bravers/engine';
import { useEffect, useRef, useState } from 'react';
import { logEvent } from './telemetry';
import { decodeSharedLog, type SharedLog } from './shareLog';
import { excludeForPlayer, rollEnemy } from './randomEnemy';
import { AccountLink } from './pages/AccountLink';
import { Battle } from './pages/Battle';
import { BattleLogPage } from './pages/BattleLog';
import { DeckBuilder, type CustomDeck } from './pages/DeckBuilder';
import { DeckDraft } from './pages/DeckDraft';
import { DeckSelect } from './pages/DeckSelect';
import { Gallery } from './pages/Gallery';
import { DuelSpace } from './pages/DuelSpace';
import { Home } from './pages/Home';
import { MyDecks } from './pages/MyDecks';
import { OnlineBattle } from './pages/OnlineBattle';
import { RoomLobby } from './pages/RoomLobby';
import { QuickMatch } from './pages/QuickMatch';
import { Shop } from './pages/Shop';
import { Spectate } from './pages/Spectate';
import { StarterSelect } from './pages/StarterSelect';
import type { SavedDeckSummary } from './online/deckTransport';
import { SupportForm } from './pages/SupportForm';
import { SupportAdminQueue } from './pages/SupportAdminQueue';
import { createBrowserIdentityLinkTransport } from './online/identityLinkTransport';
import { createBrowserSupportAdminTransport } from './online/supportAdminTransport';
import { onlineBattleMessages } from './online/onlineBattleMessages';
import { RecoveryBanner } from './online/RecoveryBanner';
import { StatusBanner } from './online/StatusBanner';
import { resolveOnlineLocale } from './online/recoveryMessages';
import { useMatchRecovery } from './online/useMatchRecovery';
import { useServiceStatus } from './online/useServiceStatus';
import { createBrowserRoomTransport } from './online/roomTransport';
import { createBrowserDuelSpaceTransport } from './online/duelSpaceTransport';
import { createBrowserQueueTransport } from './online/queueTransport';
import { createBrowserStatusTransport } from './online/statusTransport';
import { createBrowserSupportTicketTransport } from './online/supportTicketTransport';
import { parseSpectatorToken, ROOM_CODE_PATTERN } from '@bravers/protocol';

export interface BattleSetup {
  playerDeck: DeckList;
  playerDeckName: string;
  /** ログ用: プリセット / 自作 / JSON読み込み */
  playerDeckKind: 'preset' | 'custom' | 'imported';
  enemy: NamedDeck;
  /** ログ用: 敵をランダムで選んだか */
  enemyRandom: boolean;
}

type View =
  | { name: 'home' }
  | { name: 'gallery' }
  | { name: 'deckSelect' }
  | { name: 'builder' }
  | { name: 'battle'; setup: BattleSetup; nonce: number }
  | { name: 'onlineBattle' }
  | { name: 'duelSpace' }
  | { name: 'roomLobby'; initialCode: string | null }
  | { name: 'spectate'; code: string; spectatorToken: string }
  | { name: 'quickMatch' }
  | { name: 'starterSelect' }
  | { name: 'myDecks' }
  | { name: 'deckDraft'; editing: SavedDeckSummary | null }
  | { name: 'shop' }
  | {
      name: 'support';
      /** OLG-406: バトル中メニューから開かれた時だけ設定し、閉じたら対戦へ戻す。省略時はホームへ戻る。 */
      returnTo?: 'onlineBattle';
      matchContext?: { matchId: string; eventSequence: number } | null;
    }
  | { name: 'supportAdminQueue' }
  | { name: 'accountLink' }
  | { name: 'sharedLog'; log: SharedLog };

export function App() {
  const [view, setView] = useState<View>({ name: 'home' });
  const [customDeck, setCustomDeck] = useState<CustomDeck | null>(null);
  const recovery = useMatchRecovery();
  // OLG-301/OLG-402残り: 招待ルーム・クイック対戦とも専用のdeck選択画面がまだ無いため、
  // 暫定でcustomDeckがあればそれを、無ければ既存の標準デッキ先頭を使う（DeckSelect.tsxと
  // 同じ束）。専用の選択UIは後日追加する。
  const defaultRoomDeckRef = useRef<DeckList>();
  if (!defaultRoomDeckRef.current) defaultRoomDeckRef.current = sampleArchetypeDecks()[0]!.deck;
  const roomDeck = customDeck?.deck ?? defaultRoomDeckRef.current;
  const roomTransportRef = useRef<ReturnType<typeof createBrowserRoomTransport>>();
  if (!roomTransportRef.current) roomTransportRef.current = createBrowserRoomTransport();
  const duelSpaceTransportRef = useRef<ReturnType<typeof createBrowserDuelSpaceTransport>>();
  if (!duelSpaceTransportRef.current) duelSpaceTransportRef.current = createBrowserDuelSpaceTransport();
  const queueTransportRef = useRef<ReturnType<typeof createBrowserQueueTransport>>();
  if (!queueTransportRef.current) queueTransportRef.current = createBrowserQueueTransport();
  const statusTransportRef = useRef<ReturnType<typeof createBrowserStatusTransport>>();
  if (!statusTransportRef.current) statusTransportRef.current = createBrowserStatusTransport();
  const serviceStatus = useServiceStatus(statusTransportRef.current);
  const supportTransportRef = useRef<ReturnType<typeof createBrowserSupportTicketTransport>>();
  if (!supportTransportRef.current) supportTransportRef.current = createBrowserSupportTicketTransport();
  const accountLinkTransportRef = useRef<ReturnType<typeof createBrowserIdentityLinkTransport>>();
  if (!accountLinkTransportRef.current) accountLinkTransportRef.current = createBrowserIdentityLinkTransport();
  const supportAdminTransportRef = useRef<ReturnType<typeof createBrowserSupportAdminTransport>>();
  if (!supportAdminTransportRef.current) supportAdminTransportRef.current = createBrowserSupportAdminTransport();
  const onlineLocale = resolveOnlineLocale(navigator.language);

  const recoveryBanner = (
    <RecoveryBanner
      snapshot={recovery.snapshot}
      locale={onlineLocale}
      onResume={() => {
        void recovery.resume().then((ready) => {
          if (ready) setView({ name: 'onlineBattle' });
        });
      }}
      onRetry={() => {
        void recovery.retry().then((ready) => {
          if (ready) setView({ name: 'onlineBattle' });
        });
      }}
      onOpen={() => setView({ name: 'onlineBattle' })}
      onDismiss={recovery.dismissTerminal}
    />
  );

  // 公開βのログ: 全ページのアクセスを記録（どこから来たかも）
  useEffect(() => {
    logEvent('page_view', {
      page: view.name,
      ...(view.name === 'sharedLog' ? { sharedLog: `${view.log.pd} vs ${view.log.ed}` } : {}),
      ...(document.referrer ? { referrer: document.referrer } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.name]);

  // シェアされたバトルログURL（#log=…）で開かれたらプレビューを表示
  // （開いた時 + 開いたままURLを貼られた時の両方）
  useEffect(() => {
    const check = () => {
      const token = location.hash.startsWith('#log=') ? location.hash.slice(5) : null;
      if (!token) return;
      void decodeSharedLog(token).then((log) => {
        if (log) setView({ name: 'sharedLog', log });
      });
    };
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, []);

  // 招待URL（#room=CODE）で開かれたらルーム参加画面へ（OLG-300 Step G）
  useEffect(() => {
    const code = location.hash.startsWith('#room=') ? location.hash.slice(6).toUpperCase() : null;
    if (code && ROOM_CODE_PATTERN.test(code)) {
      history.replaceState(null, '', location.pathname + location.search);
      setView({ name: 'roomLobby', initialCode: code });
    }
  }, []);

  // OLG-305 残り: 観戦招待URL（#spectate=CODE&token=...）で開かれたら観戦画面へ（room codeとは
  // 別のtokenを検証してから遷移する。どちらか不正なら通常の招待URLと同様に無視してホームのまま）。
  useEffect(() => {
    if (!location.hash.startsWith('#spectate=')) return;
    const params = new URLSearchParams(location.hash.slice(1));
    const code = params.get('spectate')?.toUpperCase() ?? null;
    const spectatorToken = parseSpectatorToken(params.get('token'));
    if (code && ROOM_CODE_PATTERN.test(code) && spectatorToken) {
      history.replaceState(null, '', location.pathname + location.search);
      setView({ name: 'spectate', code, spectatorToken });
    }
  }, []);

  // OLG-112: identityLinkController.tsのcallbackはtoken等を載せずapp origin（＝この画面）へ
  // `?identityLink=success|error&...`付きで302 redirectする。そのqueryが付いていたら
  // 連携済み/失敗の表示ができるAccountLink画面へ自動で遷移する（query自体の解釈・表示は
  // AccountLink.tsx側が担う。ここではqueryが付いているかどうかだけを見る）。
  useEffect(() => {
    if (new URLSearchParams(location.search).has('identityLink')) {
      setView({ name: 'accountLink' });
    }
  }, []);

  // OLG-406 残り: 問い合わせ管理画面キューは運用者専用で、プレイヤー向けのメニューからは辿らせない。
  // `?admin=support-tickets`を直接開いた時だけ遷移する(AccountLinkのquery誘導と同じ形)。
  useEffect(() => {
    if (new URLSearchParams(location.search).get('admin') === 'support-tickets') {
      setView({ name: 'supportAdminQueue' });
    }
  }, []);

  const content = (() => {
    switch (view.name) {
      case 'home':
        return (
          <Home
            onBattle={() => setView({ name: 'deckSelect' })}
            onGallery={() => setView({ name: 'gallery' })}
            onRoomLobby={() => setView({ name: 'roomLobby', initialCode: null })}
            onDuelSpace={() => setView({ name: 'duelSpace' })}
            onQuickMatch={() => setView({ name: 'quickMatch' })}
            onStarterSelect={() => setView({ name: 'starterSelect' })}
            onMyDecks={() => setView({ name: 'myDecks' })}
            onShop={() => setView({ name: 'shop' })}
            onSupport={() => setView({ name: 'support' })}
            onAccountLink={() => setView({ name: 'accountLink' })}
            recovery={recoveryBanner}
            disabledFeatures={serviceStatus.disabledFeatures}
          />
        );
      case 'gallery':
        return <Gallery onBack={() => setView({ name: 'home' })} />;
      case 'starterSelect':
        return <StarterSelect onBack={() => setView({ name: 'home' })} />;
      case 'myDecks':
        return (
          <MyDecks
            onBack={() => setView({ name: 'home' })}
            onCreateNew={() => setView({ name: 'deckDraft', editing: null })}
            onEdit={(deck) => setView({ name: 'deckDraft', editing: deck })}
          />
        );
      case 'deckDraft':
        return (
          <DeckDraft
            existing={view.editing}
            onBack={() => setView({ name: 'myDecks' })}
            onSaved={() => setView({ name: 'myDecks' })}
          />
        );
      case 'shop':
        return <Shop onBack={() => setView({ name: 'home' })} />;
      case 'deckSelect':
        return (
          <DeckSelect
            onStart={(setup) => setView({ name: 'battle', setup, nonce: 1 })}
            onBack={() => setView({ name: 'home' })}
            custom={customDeck}
            onBuild={() => setView({ name: 'builder' })}
          />
        );
      case 'builder':
        return (
          <DeckBuilder
            initial={customDeck}
            onUse={(deck) => {
              setCustomDeck(deck);
              logEvent('custom_deck', {
                deckName: deck.name,
                characterIds: deck.deck.characterIds,
                cardIds: deck.deck.cardIds,
              });
              setView({ name: 'deckSelect' });
            }}
            onBack={() => setView({ name: 'deckSelect' })}
          />
        );
      case 'sharedLog':
        return (
          <BattleLogPage
            log={view.log}
            onHome={() => {
              // ログURLのハッシュを消してからホームへ（リロードでログに戻らないように）
              history.replaceState(null, '', location.pathname + location.search);
              setView({ name: 'home' });
            }}
          />
        );
      case 'battle':
        return (
          <Battle
            // key を変えて完全に作り直す（同じ setup の「もう一回」でも新しいバトルになる）
            key={view.nonce}
            setup={view.setup}
            onExit={() => setView({ name: 'home' })}
            onRematch={() => {
              // 「敵はランダム」で始めたなら、もう一回のたびに引き直す
              // （setup を使い回すと同じ相手が永遠に出続けてランダムに見えない）
              const s = view.setup;
              const setup = s.enemyRandom
                ? {
                    ...s,
                    enemy: rollEnemy([
                      ...excludeForPlayer(s.playerDeckKind, s.playerDeckName),
                      s.enemy.name, // 直前と同じ相手も避ける
                    ]),
                  }
                : s;
              setView({ name: 'battle', setup, nonce: view.nonce + 1 });
            }}
          />
        );
      case 'onlineBattle': {
        const online = recovery.snapshot;
        const battleMessages = onlineBattleMessages(onlineLocale);
        if (online.phase !== 'playing') {
          return (
            <Home
              onBattle={() => setView({ name: 'deckSelect' })}
              onGallery={() => setView({ name: 'gallery' })}
              onRoomLobby={() => setView({ name: 'roomLobby', initialCode: null })}
              onDuelSpace={() => setView({ name: 'duelSpace' })}
              onQuickMatch={() => setView({ name: 'quickMatch' })}
              onSupport={() => setView({ name: 'support' })}
            onAccountLink={() => setView({ name: 'accountLink' })}
              recovery={recoveryBanner}
              disabledFeatures={serviceStatus.disabledFeatures}
            />
          );
        }
        return (
          <OnlineBattle
            projection={online.projection}
            locale={onlineLocale}
            connectionLabel={battleMessages.connectionSynced}
            commandPending={online.pendingCommandId !== null}
            commandError={
              online.commandError === 'rejected'
                ? battleMessages.commandRejected
                : online.commandError === 'send_failed'
                  ? battleMessages.commandSendFailed
                  : null
            }
            recentEvents={online.recentEvents}
            onAction={(action) => { recovery.controller.sendAction(action); }}
            onExit={() => setView({ name: 'home' })}
            onSupport={() =>
              setView({
                name: 'support',
                returnTo: 'onlineBattle',
                matchContext: { matchId: online.projection.matchId, eventSequence: online.projection.eventSequence },
              })
            }
          />
        );
      }
      case 'roomLobby':
        return (
          <RoomLobby
            transport={roomTransportRef.current}
            deck={roomDeck}
            initialCode={view.initialCode}
            onRoomReady={(matchId, viewerSeat) => {
              // OLG-301: room.state==='starting'(=MatchDOが起動済み)になったら、そのまま
              // 実際の対戦へつなぐ。host→player-1、guest→player-2(RoomCoordinatorDO/
              // roomAccessController.tsのbattleStart材料と同じ対応)。
              logEvent('room_ready', { matchId, viewerSeat });
              const seat = viewerSeat === 'host' ? 'player-1' : 'player-2';
              // 成功/失敗どちらでも'onlineBattle'画面へ遷移する。失敗時はrecovery.snapshotが
              // エラー状態になっており、その画面がRecoveryBanner(エラー文言+再試行)を出す
              // （RoomLobbyには専用の再試行導線が無いため、空白/行き止まりを防ぐ）。
              void recovery.controller.connectRoomMatch(matchId, seat).then(() => {
                setView({ name: 'onlineBattle' });
              });
            }}
            onExit={() => setView({ name: 'home' })}
          />
        );
      case 'spectate':
        return (
          <Spectate
            transport={roomTransportRef.current}
            code={view.code}
            spectatorToken={view.spectatorToken}
            locale={onlineLocale}
            onExit={() => setView({ name: 'home' })}
          />
        );
      case 'duelSpace':
        return (
          <DuelSpace
            transport={duelSpaceTransportRef.current}
            onStartNpcBattle={() =>
              recovery.controller.startNpc().then((ready) => {
                if (ready) setView({ name: 'onlineBattle' });
                return ready;
              })
            }
            onExit={() => setView({ name: 'home' })}
          />
        );
      case 'quickMatch':
        return (
          <QuickMatch
            transport={queueTransportRef.current}
            deck={roomDeck}
            onMatched={(matchId, seat) => {
              // OLG-402残り: RoomLobbyのonRoomReadyと同じ形で対戦本体へつなぐ。
              // QueueDO側の規約でseat 'first'→player-1、'second'→player-2
              // （`queueDurableObject.ts`のbattleStart構築コメント参照）。
              logEvent('queue_matched', { matchId, seat });
              const viewerSeat = seat === 'first' ? 'player-1' : 'player-2';
              void recovery.controller.connectRoomMatch(matchId, viewerSeat).then(() => {
                setView({ name: 'onlineBattle' });
              });
            }}
            onExit={() => setView({ name: 'home' })}
          />
        );
      case 'support':
        return (
          <SupportForm
            transport={supportTransportRef.current}
            matchContext={view.matchContext ?? null}
            onExit={() => setView(view.returnTo === 'onlineBattle' ? { name: 'onlineBattle' } : { name: 'home' })}
          />
        );
      case 'supportAdminQueue':
        return (
          <SupportAdminQueue
            transport={supportAdminTransportRef.current}
            onExit={() => setView({ name: 'home' })}
          />
        );
      case 'accountLink':
        return (
          <AccountLink
            transport={accountLinkTransportRef.current}
            onBack={() => setView({ name: 'home' })}
          />
        );
    }
  })();

  return (
    <>
      <StatusBanner status={serviceStatus} />
      {content}
    </>
  );
}
