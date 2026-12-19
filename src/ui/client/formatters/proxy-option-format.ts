import type { MaskedAccountItem, MaskedProxyItem } from '../api-client.ts';
import { escapeSafeText } from '../dom-utils.ts';

/** Canonical proxy ID representing direct (unproxied) routing. */
export const DIRECT_PROXY_ID = 'direct';

/** Exact Vietnamese default option label matching the reference Muse Router board. */
export const DIRECT_PROXY_LABEL = 'Không dùng (trực tiếp)';

/** Single `<option>` descriptor rendered inside a proxy assignment dropdown. */
export interface ProxyOptionViewModel {
  readonly value: string;
  readonly label: string;
  readonly selected: boolean;
}

/**
 * Formats a registered HTTP proxy option label matching the reference board format,
 * e.g. `"✓ proxy 1 (US)"` (status checkmark for verified/healthy proxies, display name
 * or `host:port` fallback, and uppercase country code in parentheses when known).
 */
export function formatProxyOptionLabel(proxy: MaskedProxyItem): string {
  const baseName =
    proxy.displayName !== null && proxy.displayName.trim().length > 0
      ? proxy.displayName.trim()
      : `${proxy.host}:${proxy.port}`;

  const lastTest = proxy.lastTest;
  const prefix =
    lastTest?.status === 'ok' ? '✓ ' : lastTest?.status === 'failed' ? '✕ ' : '';
  const countryCode =
    lastTest?.countryCode !== null &&
    lastTest?.countryCode !== undefined &&
    lastTest.countryCode.trim().length > 0
      ? ` (${lastTest.countryCode.trim().toUpperCase()})`
      : '';

  return `${prefix}${baseName}${countryCode}`;
}

/**
 * Builds the complete ordered option list for a proxy selector, always placing
 * `"Không dùng (trực tiếp)"` (`direct`) first followed by formatted registered proxies.
 * Preserves an unknown assigned `proxyId` as a fallback option when not in the registry.
 */
export function buildProxySelectOptions(
  proxies: readonly MaskedProxyItem[],
  selectedProxyId: string,
): readonly ProxyOptionViewModel[] {
  const normalizedSelected =
    selectedProxyId.trim().length === 0 ? DIRECT_PROXY_ID : selectedProxyId.trim();

  const options: ProxyOptionViewModel[] = [
    {
      value: DIRECT_PROXY_ID,
      label: DIRECT_PROXY_LABEL,
      selected: normalizedSelected === DIRECT_PROXY_ID,
    },
  ];

  let matchedSelected = normalizedSelected === DIRECT_PROXY_ID;

  for (const proxy of proxies) {
    const isSelected = proxy.id === normalizedSelected;
    if (isSelected) {
      matchedSelected = true;
    }
    options.push({
      value: proxy.id,
      label: formatProxyOptionLabel(proxy),
      selected: isSelected,
    });
  }

  if (!matchedSelected) {
    options.push({
      value: normalizedSelected,
      label: `${normalizedSelected} (chưa đồng bộ)`,
      selected: true,
    });
  }

  return options;
}

/**
 * Renders safe HTML `<option>` tags for a proxy `<select>` element.
 */
export function renderProxySelectOptionsHtml(
  proxies: readonly MaskedProxyItem[],
  selectedProxyId: string,
): string {
  return buildProxySelectOptions(proxies, selectedProxyId)
    .map((option) => {
      const selectedAttr = option.selected ? ' selected' : '';
      return `<option value="${escapeSafeText(option.value)}"${selectedAttr}>${escapeSafeText(option.label)}</option>`;
    })
    .join('');
}

/**
 * Renders the inline per-account proxy assignment `<select>` dropdown inside the Account Pool table.
 */
export function renderAccountProxyDropdownHtml(
  account: MaskedAccountItem,
  proxies: readonly MaskedProxyItem[],
  disabled: boolean = false,
): string {
  const safeId = escapeSafeText(account.id);
  const safeCurrent = escapeSafeText(
    account.proxyId.trim().length > 0 ? account.proxyId : DIRECT_PROXY_ID,
  );
  const safeLabel = escapeSafeText(account.label.trim().length > 0 ? account.label : account.id);
  const disabledAttr = disabled ? ' disabled' : '';
  const optionsHtml = renderProxySelectOptionsHtml(proxies, account.proxyId);

  return (
    `<select class="select select--compact" data-action="change-account-proxy" ` +
    `data-account-id="${safeId}" data-current-proxy="${safeCurrent}" ` +
    `aria-label="Chọn proxy cho tài khoản ${safeLabel}"${disabledAttr}>` +
    optionsHtml +
    '</select>'
  );
}
