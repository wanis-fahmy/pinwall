import { t } from '../lib/i18n.ts';
import { Layout, renderDocument } from './layout.tsx';

/** How finishing a connection went (design §8.1). */
export type ConnectPageKind = 'connected' | 'expired' | 'failed';

/**
 * The page the runtime's return URL ends on: the account is connected and the person can go back
 * to the page they were reviewing, or it is not and they start again from there.
 */
export function renderConnectPage(p: { kind: ConnectPageKind; title: string; requestId: string }) {
  const heading = t(`mcpConnect.${p.kind}.title`, { title: p.title });
  return renderDocument(
    <Layout title={heading}>
      <h1 class="pw-title">{heading}</h1>
      <p class="pw-message">{t(`mcpConnect.${p.kind}.message`, { title: p.title })}</p>
      {p.kind === 'connected' ? null : (
        <p class="pw-meta">
          {t('error.requestId')} <code>{p.requestId}</code>
        </p>
      )}
    </Layout>,
  );
}
