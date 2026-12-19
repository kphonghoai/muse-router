const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const COOKIE_SECRET_PATTERN =
  /\b(hatch_sess|hatch_vml|hatch_vmi|hatch_gw|hatch_native_auth_device|datr)\s*=\s*([^\s;,'"]+)/gi;
const API_KEY_SECRET_PATTERN = /\bm2a_[A-Za-z0-9-]+_[A-Za-z0-9_-]+\b/g;
const BEARER_SECRET_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const URL_CREDENTIAL_PATTERN = /(https?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi;

/** Minimal text-node container interface accepted by {@link setTextContent}. */
export interface TextContentTarget {
  textContent: string | null;
}

/** Minimal child-clearing interface accepted by {@link clearChildren}. */
export interface ClearableContainer {
  replaceChildren?: () => void;
  firstChild?: ChildNode | null;
  removeChild?: (child: ChildNode) => ChildNode;
}

/** Options accepted by {@link createTextElement}. */
export interface CreateTextElementOptions {
  readonly className?: string;
  readonly attrs?: Readonly<Record<string, string>>;
}

/**
 * Escapes HTML special characters (`&`, `<`, `>`, `"`, `'`) to prevent XSS injection
 * when constructing static HTML fragments.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Strips any accidental sensitive credentials (Muse cookies, `m2a_` API keys, Bearer tokens,
 * and URL-embedded proxy passwords) before text is rendered in the DOM or error banners.
 */
export function sanitizeDisplayText(value: string): string {
  return value
    .replace(COOKIE_SECRET_PATTERN, '$1=[REDACTED]')
    .replace(API_KEY_SECRET_PATTERN, '[REDACTED]')
    .replace(BEARER_SECRET_PATTERN, 'Bearer [REDACTED]')
    .replace(URL_CREDENTIAL_PATTERN, '$1[REDACTED]$3');
}

/**
 * Redacts sensitive tokens and escapes HTML entities in one step for safe template interpolation.
 */
export function escapeSafeText(value: string): string {
  return escapeHtml(sanitizeDisplayText(value));
}

/**
 * Safely assigns sanitized plain text to any DOM element via `textContent`.
 */
export function setTextContent(target: TextContentTarget, text: string): void {
  target.textContent = sanitizeDisplayText(text);
}

/**
 * Removes all child nodes from a container element cleanly.
 */
export function clearChildren(container: ClearableContainer): void {
  if (typeof container.replaceChildren === 'function') {
    container.replaceChildren();
    return;
  }
  if (typeof container.removeChild === 'function') {
    while (container.firstChild !== null && container.firstChild !== undefined) {
      container.removeChild(container.firstChild);
    }
  }
}

function isSafeAttribute(name: string, value: string): boolean {
  const loweredName = name.trim().toLowerCase();
  if (loweredName.length === 0 || loweredName.startsWith('on')) {
    return false;
  }
  if (loweredName === 'href' || loweredName === 'src') {
    const loweredValue = value.trim().toLowerCase();
    if (loweredValue.startsWith('javascript:') || loweredValue.startsWith('data:')) {
      return false;
    }
  }
  return true;
}

/**
 * Creates a DOM element with sanitized text content and strictly validated attributes
 * (blocking inline `on*` event handlers and `javascript:`/`data:` URLs).
 */
export function createTextElement(
  doc: Document,
  tagName: string,
  text: string,
  options: CreateTextElementOptions = {},
): HTMLElement {
  const element = doc.createElement(tagName);
  if (options.className !== undefined && options.className.length > 0) {
    element.className = options.className;
  }
  if (options.attrs !== undefined) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (isSafeAttribute(name, value)) {
        element.setAttribute(name, value);
      }
    }
  }
  element.textContent = sanitizeDisplayText(text);
  return element;
}

/**
 * Formats an integer counter with tabular thousands separators (e.g., `4410` -> `4,410`).
 */
export function formatInteger(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return Math.trunc(value).toLocaleString('en-US');
}

/**
 * Formats a success ratio as a compact percentage string (`0%` when denominator is zero).
 */
export function formatPercent(numerator: number, denominator: number): string {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return '0%';
  }
  const clamped = Math.max(0, Math.min(100, (numerator / denominator) * 100));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}
