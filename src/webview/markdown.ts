import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';
import { escapeHtml } from './icons';

const marked = new Marked({ gfm: true, breaks: true });
export const codeBlockStore = new Map<string, { code: string; lang: string }>();

let activeRenderMessageId = '';
let activeRenderBlockIdx = 0;

export function sanitizeLinkHref(rawHref?: string | null): string | null {
  if (!rawHref) return null;
  const trimmed = String(rawHref).trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function sanitizeImageSrc(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  const trimmed = String(rawUrl).trim();
  if (
    /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif);base64,/i.test(trimmed) ||
    /^(?:vscode-webview-resource:|https:\/\/[^"'\s<>]+\.vscode-cdn\.net\/|blob:)/i.test(
      trimmed
    )
  ) {
    return escapeHtml(trimmed);
  }
  return '';
}

marked.use({
  renderer: {
    // Neutralize raw HTML tags inside Markdown so prompt-injected <button data-approval-decision="allow_bypass">
    // or <style> overlays can NEVER enter the Webview DOM.
    html(token: { raw?: string; text?: string }) {
      return escapeHtml(token.raw ?? token.text ?? '');
    },
    link(
      this: any,
      token: {
        href?: string;
        title?: string | null;
        tokens?: any[];
        text?: string;
      }
    ) {
      const labelHtml = token.tokens
        ? this.parser.parseInline(token.tokens)
        : escapeHtml(token.text || '');
      const safeHref = sanitizeLinkHref(token.href);
      if (!safeHref) {
        return labelHtml;
      }
      const titleAttr = token.title
        ? ` title="${escapeHtml(token.title)}"`
        : '';
      return `<a href="${escapeHtml(safeHref)}"${titleAttr} rel="noopener noreferrer">${labelHtml}</a>`;
    },
    image(token: { href?: string; title?: string | null; text?: string }) {
      const safeSrc = sanitizeImageSrc(token.href);
      const alt = escapeHtml(token.text || 'obraz');
      if (!safeSrc) {
        return `<span class="muted">[obraz: ${alt}]</span>`;
      }
      const titleAttr = token.title
        ? ` title="${escapeHtml(token.title)}"`
        : '';
      return `<img src="${safeSrc}" alt="${alt}"${titleAttr} style="max-width:100%;border-radius:6px;" />`;
    },
    codespan(token: { text: string }) {
      const raw = token.text || '';
      const fileMatch =
        /^([A-Za-z0-9_.\-/\\]+\.(?:ts|tsx|js|jsx|py|lua|luau|json|md|css|html|toml|yml|yaml|rs|go|cpp|c|h|cs|sql|sh|ps1))(?::(\d+))?$/.exec(
          raw.trim()
        );
      if (fileMatch) {
        const fp = fileMatch[1];
        const ln = fileMatch[2] || '';
        return `<code class="file-link-code" data-open-file="${escapeHtml(fp)}" ${ln ? `data-open-line="${ln}"` : ''} title="Kliknij, aby otworzyć w VS Code">${escapeHtml(raw)}</code>`;
      }
      return `<code>${escapeHtml(raw)}</code>`;
    },
    code(token: { text: string; lang?: string }) {
      const lang = (token.lang || '').trim().split(/\s+/)[0] || '';
      const rawCode = token.text || '';
      const key = `${activeRenderMessageId}:${activeRenderBlockIdx++}`;
      codeBlockStore.set(key, { code: rawCode, lang });

      let highlighted = escapeHtml(rawCode);
      try {
        if (lang && hljs.getLanguage(lang)) {
          highlighted = hljs.highlight(rawCode, { language: lang }).value;
        } else if (rawCode.length < 15000) {
          highlighted = hljs.highlightAuto(rawCode).value;
        }
      } catch {
        // fallback
      }

      return `
        <div class="code-block-wrap">
          <div class="code-block-header">
            <span class="code-block-lang">${escapeHtml(lang || 'text')}</span>
            <div class="code-block-actions">
              <button class="code-btn" data-code-action="copy" data-code-key="${escapeHtml(key)}">Kopiuj</button>
              <button class="code-btn" data-code-action="insert" data-code-key="${escapeHtml(key)}">Wstaw</button>
              <button class="code-btn" data-code-action="diff" data-code-key="${escapeHtml(key)}">Diff</button>
              <button class="code-btn" data-code-action="newfile" data-code-key="${escapeHtml(key)}">Nowy plik</button>
            </div>
          </div>
          <pre><code class="hljs">${highlighted}</code></pre>
        </div>
      `;
    },
  } as any,
});

export function renderMarkdown(mdText: string, messageId: string): string {
  if (!mdText) return '';
  activeRenderMessageId = messageId;
  activeRenderBlockIdx = 0;
  return marked.parse(mdText) as string;
}
