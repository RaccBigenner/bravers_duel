import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { RecoveryPreview } from './online/RecoveryPreview';
import { StarterSelectPreview } from './online/StarterSelectPreview';
// カードデザインのCSSは管理画面と共有している。画面ごとのCSSより先に読む
import './cardFrame.css';
import './styles.css';
import './online.css';

const query = import.meta.env.DEV ? new URLSearchParams(window.location.search) : null;
const previewMode = query?.get('__recovery_preview') ?? null;
const starterPreviewMode = query?.get('__starter_preview') ?? null;

function previewApp() {
  if (previewMode === 'offer' || previewMode === 'playing') {
    return <RecoveryPreview mode={previewMode} />;
  }
  if (starterPreviewMode === 'list' || starterPreviewMode === 'empty' || starterPreviewMode === 'error') {
    return <StarterSelectPreview mode={starterPreviewMode} />;
  }
  return <App />;
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>{previewApp()}</React.StrictMode>,
);
