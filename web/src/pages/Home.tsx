import { cardByPrintingId } from '@bravers/engine';
import type { ServiceStatusFeature } from '@bravers/protocol';
import { useState, type ReactNode } from 'react';
import { CardFrame } from '../CardFrame';
import { IMG } from '../cardAssets';
import { RulesModal } from './RulesModal';

/** OLG-407: 機能停止時に出す短い理由（開発中バッジと同じ場所に差し替え表示する）。
 * 既存バッジと同程度の短さに揃え、375px幅でもボタン本文と重ならないようにする。 */
const FEATURE_STOPPED_NOTE = '現在停止中';

export function Home({
  onBattle,
  onGallery,
  onRoomLobby,
  onDuelSpace,
  onQuickMatch,
  onStarterSelect,
  onMyDecks,
  onShop,
  onSupport,
  onAccountLink,
  recovery,
  disabledFeatures = [],
}: {
  onBattle: () => void;
  onGallery: () => void;
  onRoomLobby: () => void;
  onDuelSpace: () => void;
  onQuickMatch: () => void;
  onStarterSelect?: () => void;
  onMyDecks?: () => void;
  onShop?: () => void;
  onSupport: () => void;
  /** OLG-112: LINE/Google連携画面への入口。まだtransportの用意ができていない呼び出し元では省略できる。 */
  onAccountLink?: () => void;
  recovery?: ReactNode;
  /** OLG-407: 障害/混雑/メンテナンス時に運用者が個別に止めたオンライン機能。 */
  disabledFeatures?: readonly ServiceStatusFeature[];
}) {
  const [showRules, setShowRules] = useState(false);
  const isStopped = (feature: ServiceStatusFeature) => disabledFeatures.includes(feature);

  return (
    <div className="home">
      <div className="home-inner">
        <div className="home-logo">
          <div className="home-cards">
            <div className="home-card l">
              <CardFrame card={cardByPrintingId('1-A003-USR')} width={82} upright />
            </div>
            <div className="home-card c">
              <img src={IMG('back')} alt="" />
            </div>
            <div className="home-card r">
              <CardFrame card={cardByPrintingId('1-A004-USR')} width={82} upright />
            </div>
          </div>
          <h1 className="home-title-logo">
            <img src={IMG('logo')} alt="BRAVER'S DUEL" />
          </h1>
          <p className="home-tagline">回転式パーティキャラクターカードバトル</p>
        </div>
        {recovery}
        <div className="home-menu">
          <button className="big-btn primary" onClick={onBattle}>
            バトル
            <span className="btn-note">CPUと対戦</span>
          </button>
          <button className="big-btn secondary" onClick={onDuelSpace} disabled={isStopped('duelSpace')}>
            デュエルスペース
            <span className="btn-note">{isStopped('duelSpace') ? FEATURE_STOPPED_NOTE : '開発中'}</span>
          </button>
          <button className="big-btn secondary" onClick={onQuickMatch} disabled={isStopped('quickMatch')}>
            クイック対戦
            <span className="btn-note">
              {isStopped('quickMatch') ? FEATURE_STOPPED_NOTE : '自動で相手を探す（開発中）'}
            </span>
          </button>
          <button className="big-btn secondary" onClick={onRoomLobby} disabled={isStopped('roomInvite')}>
            友達と対戦
            <span className="btn-note">
              {isStopped('roomInvite') ? FEATURE_STOPPED_NOTE : '招待ルーム（開発中）'}
            </span>
          </button>
          <button className="big-btn secondary" onClick={() => setShowRules(true)}>
            あそびかた
          </button>
          <button className="big-btn secondary" onClick={onGallery}>
            カード一覧
          </button>
          {onStarterSelect && (
            <button className="big-btn secondary" onClick={onStarterSelect}>
              スターターを選ぶ
              <span className="btn-note">オンライン版・準備中</span>
            </button>
          )}
          {onMyDecks && (
            <button className="big-btn secondary" onClick={onMyDecks}>
              マイデッキ
              <span className="btn-note">オンライン版・所持カードで編成</span>
            </button>
          )}
          {onShop && (
            <button className="big-btn secondary" onClick={onShop}>
              NPCシングルカード店
              <span className="btn-note">オンライン版・BPで売買</span>
            </button>
          )}
          <button className="big-btn secondary" onClick={onSupport}>
            お問い合わせ・ご意見
          </button>
        </div>
        <p className="home-note">
          プロトタイプ版 — まずはCPU対戦をお試しください。
          対戦結果とデッキはこのブラウザに保存されませんが、デッキはJSONで書き出せます。
        </p>
        <p className="home-retention-notice" role="note">
          <strong>アカウントについて</strong>
          <span>365日間利用がなく、購入・所持カードなどの保護対象がないゲストアカウントは、データ整理の対象になることがあります。</span>
          <span>スターターを受け取る前にLINEまたはGoogleを連携すると、アカウントを保護できます。</span>
          {onAccountLink && (
            <button
              className="chip"
              onClick={onAccountLink}
              style={{
                justifySelf: 'start',
                minHeight: 44,
                padding: '3px 16px',
                display: 'flex',
                alignItems: 'center',
              }}
            >
              LINE/Googleと連携する
            </button>
          )}
        </p>
      </div>
      {showRules && <RulesModal onClose={() => setShowRules(false)} />}
    </div>
  );
}
