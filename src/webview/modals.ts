import {
  BLENDER_ESSENTIAL_TOOLS,
  getBuiltInMcpPresets,
} from '../sharedConstants';
import type {
  CatalogModel,
  ImageAttachment,
  StateSnapshot,
} from '../types';
import {
  escapeHtml,
  formatCompactTokens,
  formatNum,
  formatResetCountdown,
  IC,
  sliderGradient,
} from './icons';
import { sanitizeImageSrc } from './markdown';

export interface LightboxViewState {
  image: ImageAttachment | null;
  compareMode: boolean;
  compareLeftId: string | null;
  compareRightId: string | null;
  sliderPct: number;
}

export function renderModelsAndSettingsModal(
  appState: StateSnapshot | null
): string {
  if (!appState) return '';
  const { providers, sampling } = appState;

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Dostawcy, modele i parametry generowania</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <!-- Providers Catalog -->
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span class="section-label">Twórcy / Dostawcy modeli (live z API)</span>
            <button class="btn" data-action="sync-all-providers">
              <span class="${appState.isSyncingModels ? 'spin' : ''}" style="display:inline-flex">${IC.refresh}</span>
              Odśwież najnowsze modele
            </button>
          </div>

          ${providers
            .map(
              (p) => `
            <div class="card-box">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                <div style="display:flex;align-items:center;gap:10px;">
                  <label class="switch">
                    <input type="checkbox" data-provider-toggle="${escapeHtml(p.id)}" ${p.enabled ? 'checked' : ''} />
                    <span class="switch-slider"></span>
                  </label>
                  <div>
                    <div style="font-weight:600;font-size:13px;">${escapeHtml(p.name)}</div>
                    <div style="font-size:11px;color:var(--muted);font-family:var(--mono)">
                      ${p.models.length} modeli${p.lastSyncedAt ? ` · zsync. ${new Date(p.lastSyncedAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}` : ''}
                      ${p.hasApiKey ? ' · klucz zapisany' : p.id === 'local' ? ' · bez klucza' : ' · brak klucza'}
                    </div>
                  </div>
                </div>
                <button class="btn" data-sync-provider="${escapeHtml(p.id)}">
                  ${IC.refresh} Pobierz modele
                </button>
              </div>
              ${p.syncError ? `<div class="msg-error" style="padding:6px 9px;font-size:11.5px;">${escapeHtml(p.syncError)}</div>` : ''}
              ${
                p.enabled
                  ? `
                <div class="field-grid">
                  <div class="field">
                    <label>Base URL</label>
                    <input data-prov-url="${escapeHtml(p.id)}" value="${escapeHtml(p.baseUrl)}" />
                  </div>
                  <div class="field">
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                      <span>Klucz API ${p.hasApiKey ? '(zapisany — zostaw puste aby zachować)' : p.id === 'local' ? '(opcjonalny)' : ''}</span>
                      ${p.hasApiKey ? `<button type="button" class="code-btn" data-clear-provider-key="${escapeHtml(p.id)}" title="Usuń zapisany klucz z SecretStorage">Usuń klucz</button>` : ''}
                    </label>
                    <input data-prov-key="${escapeHtml(p.id)}" type="password" placeholder="${p.hasApiKey ? '••••••••••••' : 'Wklej klucz API'}" />
                  </div>
                </div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <div style="display:flex;gap:6px;flex:1;min-width:220px;">
                    <input data-prov-custom-model="${escapeHtml(p.id)}" placeholder="Opcjonalnie: dodaj własny ID modelu..." style="flex:1;background:var(--surface);color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:5px 8px;font-size:12px;" />
                    <button class="btn" data-add-custom-model="${escapeHtml(p.id)}">Dodaj ID</button>
                  </div>
                  <button class="btn primary" data-save-provider="${escapeHtml(p.id)}">Zapisz i zaciągnij</button>
                </div>
              `
                  : ''
              }
            </div>
          `
            )
            .join('')}

          <!-- Sampling Sliders (Local Models Only) -->
          <span class="section-label" style="margin-top:4px;">Parametry generowania — tylko modele lokalne</span>
          <div class="card-box">
            <div style="font-size:11.5px;color:var(--muted);">
              Te suwaki działają wyłącznie dla lokalnego serwera (Qwen / llama.cpp / LM Studio). Płatne API (Anthropic, Google, OpenRouter, OpenAI) działają samoistnie na własnych domyślnych ustawieniach API.
            </div>
            <div class="slider-row">
              <div class="slider-head">
                <span>Temperature</span>
                <span class="slider-val" id="val-temp">${sampling.temperature.toFixed(2)}</span>
              </div>
              <input id="s-temp" type="range" class="mint-slider" min="0" max="2" step="0.05" value="${sampling.temperature}" style="${sliderGradient(sampling.temperature, 0, 2)}" />
              <span class="slider-hint">0 = najbardziej przewidywalne i powtarzalne odpowiedzi</span>
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Top-p</span>
                <span class="slider-val" id="val-topp">${sampling.topP.toFixed(2)}</span>
              </div>
              <input id="s-topp" type="range" class="mint-slider" min="0" max="1" step="0.01" value="${sampling.topP}" style="${sliderGradient(sampling.topP, 0, 1)}" />
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Top-k</span>
                <span class="slider-val" id="val-topk">${sampling.topK}</span>
              </div>
              <input id="s-topk" type="range" class="mint-slider" min="0" max="100" step="1" value="${sampling.topK}" style="${sliderGradient(sampling.topK, 0, 100)}" />
              <span class="slider-hint">0 = wyłączone (dla lokalnych modeli Qwen/llama.cpp typowo 20)</span>
            </div>

            <div class="field-grid" style="margin-top:4px;">
              <div class="field full">
                <label>Max output tokens (puste = MAX, dopóki nie skończy zadania)</label>
                <input id="s-maxout" type="number" min="0" placeholder="Bez limitu (MAX)" value="${sampling.maxOutputTokens ?? ''}" />
              </div>
            </div>

            <div style="display:flex;align-items:center;justify-content:flex-end;gap:10px;padding-top:4px;">
              <button class="btn primary" data-action="save-sampling">Zapisz parametry</button>
            </div>
          </div>

          <!-- Local Speech-to-Text (faster-whisper CPU, zero background process) -->
          <span class="section-label" style="margin-top:4px;">Rozpoznawanie mowy (Speech-to-Text · lokalny faster-whisper)</span>
          <div class="card-box">
            <div style="font-size:11.5px;color:var(--muted);">
              Działa w 100% na CPU (0 MB VRAM) przez <code>uv</code> + <code>faster-whisper</code>. Uruchamia się wyłącznie po kliknięciu mikrofonu (<kbd>Ctrl+Shift+M</kbd>) i zamyka natychmiast po transkrypcji — zero procesów w tle.
            </div>
            <div class="field-grid">
              <div class="field">
                <label>Model Whisper (CPU int8)</label>
                <select id="stt-model">
                  <option value="base" ${appState.sttSettings.model === 'base' ? 'selected' : ''}>base (najszybszy, ~150 MB)</option>
                  <option value="small" ${appState.sttSettings.model === 'small' ? 'selected' : ''}>small (zalecany balans PL/EN, ~500 MB)</option>
                  <option value="medium" ${appState.sttSettings.model === 'medium' ? 'selected' : ''}>medium (bardzo dokładny, ~1.5 GB)</option>
                  <option value="large-v3-turbo" ${appState.sttSettings.model === 'large-v3-turbo' ? 'selected' : ''}>large-v3-turbo (najwyższa jakość, ~1.6 GB)</option>
                </select>
              </div>
              <div class="field">
                <label>Język dyktowania</label>
                <select id="stt-lang">
                  <option value="pl" ${appState.sttSettings.language === 'pl' ? 'selected' : ''}>Polski (pl)</option>
                  <option value="auto" ${appState.sttSettings.language === 'auto' ? 'selected' : ''}>Auto-wykrywanie (PL / EN)</option>
                  <option value="en" ${appState.sttSettings.language === 'en' ? 'selected' : ''}>Angielski (en)</option>
                </select>
              </div>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:2px;">
              <label style="display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--fg-soft);cursor:pointer;">
                <input id="stt-autosend" type="checkbox" ${appState.sttSettings.autoSend ? 'checked' : ''} />
                <span>Automatycznie wyślij wiadomość po zakończeniu transkrypcji</span>
              </label>
              <button class="btn primary" data-action="save-stt">Zapisz STT</button>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn" data-close-modal="true">Zamknij</button>
        </div>
      </div>
    </div>
  `;
}

export function renderUsageModal(appState: StateSnapshot | null): string {
  if (!appState) return '';
  const { usage } = appState;
  const rl = usage.claude.apiRateLimit;

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Zużycie 5h / 7 dni (Claude, Gemini i poszczególne modele)</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <!-- Claude Summary -->
          <div class="card-box">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
              <span style="display:inline-flex;align-items:center;gap:7px;font-weight:600;">
                <span class="vendor-dot claude"></span> Claude (Anthropic)
              </span>
              <span style="font-size:11.5px;font-family:var(--mono);color:var(--muted)">
                5h: ${formatCompactTokens(usage.claude.window5h.totalTokens)} tok (${usage.claude.window5h.requests} zap., reset ${formatResetCountdown(usage.claude.window5h.nextResetAt)}) · 7d: ${formatCompactTokens(usage.claude.window7d.totalTokens)} tok ($${usage.claude.window7d.costUsd.toFixed(4)})
              </span>
            </div>
            ${
              rl
                ? `<div style="font-size:11.5px;font-family:var(--mono);color:var(--accent-bright);background:var(--accent-dim);padding:6px 9px;border-radius:6px;">
                     Anthropic API Rate-Limit: ${rl.tokensRemaining !== undefined ? `${formatNum(rl.tokensRemaining)} / ${formatNum(rl.tokensLimit || 0)} tok/min` : ''}${rl.requestsRemaining !== undefined ? ` · ${rl.requestsRemaining}/${rl.requestsLimit} req/min` : ''}
                   </div>`
                : ''
            }
            ${
              usage.claude.perModel.length > 0
                ? `<div style="display:flex;flex-direction:column;gap:5px;">
                    ${usage.claude.perModel
                      .map(
                        (m) => `
                      <div class="usage-model-row">
                        <div><strong>${escapeHtml(m.modelName)}</strong></div>
                        <div style="font-family:var(--mono)">5h: ${formatCompactTokens(m.window5h.totalTokens)} tok (${m.window5h.requests})</div>
                        <div style="font-family:var(--mono)">7d: ${formatCompactTokens(m.window7d.totalTokens)} tok ($${m.window7d.costUsd.toFixed(4)})</div>
                      </div>
                    `
                      )
                      .join('')}
                  </div>`
                : ''
            }
          </div>

          <!-- Gemini Summary + Per Model -->
          <div class="card-box">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
              <span style="display:inline-flex;align-items:center;gap:7px;font-weight:600;">
                <span class="vendor-dot gemini"></span> Gemini (Google) — per model
              </span>
              <span style="font-size:11.5px;font-family:var(--mono);color:var(--muted)">
                5h: ${formatCompactTokens(usage.gemini.window5h.totalTokens)} tok (reset ${formatResetCountdown(usage.gemini.window5h.nextResetAt)}) · 7d: ${formatCompactTokens(usage.gemini.window7d.totalTokens)} tok ($${usage.gemini.window7d.costUsd.toFixed(4)})
              </span>
            </div>
            <div style="display:flex;flex-direction:column;gap:5px;">
              ${usage.gemini.perModel
                .map(
                  (m) => `
                <div class="usage-model-row">
                  <div>
                    <strong>${escapeHtml(m.modelName)}</strong>
                    <div style="font-size:10.5px;color:var(--muted);font-family:var(--mono)">${escapeHtml(m.modelId)}</div>
                  </div>
                  <div style="font-family:var(--mono)">5h: ${formatCompactTokens(m.window5h.totalTokens)} tok (${m.window5h.requests} zap.)</div>
                  <div style="font-family:var(--mono)">7d: ${formatCompactTokens(m.window7d.totalTokens)} tok ($${m.window7d.costUsd.toFixed(4)})</div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>

          <!-- All Models -->
          <div class="card-box">
            <span class="section-label">Wszystkie używane modele (w tym lokalny Qwen)</span>
            <div style="display:flex;flex-direction:column;gap:5px;">
              ${usage.allModels
                .map(
                  (m) => `
                <div class="usage-model-row">
                  <div>
                    <strong>${escapeHtml(m.modelName)}</strong>
                    <div style="font-size:10.5px;color:var(--muted);font-family:var(--mono)">${escapeHtml(m.providerId)}</div>
                  </div>
                  <div style="font-family:var(--mono)">5h: ${formatCompactTokens(m.window5h.totalTokens)} tok (${m.window5h.requests})</div>
                  <div style="font-family:var(--mono)">7d: ${formatCompactTokens(m.window7d.totalTokens)} tok (${m.window7d.requests})</div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>
        </div>
        <div class="modal-footer" style="justify-content:space-between;">
          <div style="display:flex;gap:6px;">
            <button class="btn" data-reset-usage="5h">Wyczyść 5h</button>
            <button class="btn danger" data-reset-usage="all">Wyczyść wszystko</button>
          </div>
          <button class="btn primary" data-close-modal="true">Zamknij</button>
        </div>
      </div>
    </div>
  `;
}

export function renderMcpModal(appState: StateSnapshot | null): string {
  if (!appState) return '';
  const serversHtml = appState.mcpConfigs
    .map((cfg) => {
      const st = appState.mcpStates.find((s) => s.id === cfg.id) || {
        id: cfg.id,
        status: 'disconnected',
        tools: [],
      };
      const enabledCount =
        cfg.enabledTools === null || cfg.enabledTools === undefined
          ? st.tools.length
          : st.tools.filter((t) => cfg.enabledTools!.includes(t.name)).length;
      const tokensSum = st.tools
        .filter(
          (t) =>
            cfg.enabledTools === null ||
            cfg.enabledTools === undefined ||
            cfg.enabledTools.includes(t.name)
        )
        .reduce((a, b) => a + b.estimatedTokens, 0);

      const availableToolNames = st.tools.map((t) => t.name);
      const builtInPresets = getBuiltInMcpPresets(cfg.id, availableToolNames);
      const customPresets = Array.isArray(cfg.presets) ? cfg.presets : [];
      const estimatePresetTok = (toolList: string[]) =>
        st.tools
          .filter((t) => toolList.includes(t.name))
          .reduce((a, b) => a + b.estimatedTokens, 0);
      const isSameToolSet = (toolList: string[]) => {
        if (!Array.isArray(cfg.enabledTools)) return false;
        const activeInServer = st.tools
          .filter((t) => cfg.enabledTools!.includes(t.name))
          .map((t) => t.name);
        const presetInServer = st.tools
          .filter((t) => toolList.includes(t.name))
          .map((t) => t.name);
        if (
          activeInServer.length === 0 ||
          activeInServer.length !== presetInServer.length
        ) {
          return false;
        }
        const setA = new Set(activeInServer);
        return presetInServer.every((n) => setA.has(n));
      };

      return `
        <div class="card-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="status-dot ${st.status}"></span>
              <strong>${escapeHtml(cfg.id)}</strong>
              <span style="font-size:11px;color:var(--muted);font-family:var(--mono)">${escapeHtml(cfg.command)} ${escapeHtml(cfg.args.join(' '))}</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <label class="switch">
                <input type="checkbox" data-mcp-toggle="${escapeHtml(cfg.id)}" ${cfg.enabled ? 'checked' : ''} />
                <span class="switch-slider"></span>
              </label>
              <button class="btn" data-mcp-restart="${escapeHtml(cfg.id)}">${IC.refresh} Połącz</button>
              <button class="btn danger" data-mcp-delete="${escapeHtml(cfg.id)}">${IC.trash}</button>
            </div>
          </div>
          ${st.error ? `<div class="msg-error">${escapeHtml(st.error)}</div>` : ''}
          ${
            st.tools.length > 0
              ? `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;">
              <span style="font-family:var(--mono);color:var(--muted)">Narzędzia: <strong style="color:var(--fg)">${enabledCount}/${st.tools.length}</strong> (~${formatCompactTokens(tokensSum)} tok)</span>
              <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
                <button class="code-btn ${cfg.enabledTools === null || cfg.enabledTools === undefined ? 'active' : ''}" data-mcp-tools-all="${escapeHtml(cfg.id)}">Wszystkie</button>
                ${builtInPresets
                  .map((pr) => {
                    const pTok = estimatePresetTok(pr.tools);
                    const activeCls = isSameToolSet(pr.tools) ? 'active' : '';
                    return `<button class="code-btn ${activeCls}" data-mcp-apply-preset="${escapeHtml(pr.id)}" data-mcp-server="${escapeHtml(cfg.id)}" title="Włącz preset ${escapeHtml(pr.name)}${pTok > 0 ? ` (~${formatCompactTokens(pTok)} tok)` : ''}">${escapeHtml(pr.name)}</button>`;
                  })
                  .join('')}
                ${customPresets
                  .map((pr) => {
                    const pTok = estimatePresetTok(pr.tools);
                    const activeCls = isSameToolSet(pr.tools) ? 'active' : '';
                    return `<span class="preset-chip-wrap ${activeCls}">
                      <button class="code-btn ${activeCls}" data-mcp-apply-preset="${escapeHtml(pr.id)}" data-mcp-server="${escapeHtml(cfg.id)}" title="Własny preset: ${escapeHtml(pr.name)} (${pr.tools.length} narzędzi${pTok > 0 ? `, ~${formatCompactTokens(pTok)} tok` : ''})">${escapeHtml(pr.name)}</button>
                      <button class="preset-del-btn" data-mcp-delete-preset="${escapeHtml(pr.id)}" data-mcp-server="${escapeHtml(cfg.id)}" title="Usuń preset ${escapeHtml(pr.name)}">×</button>
                    </span>`;
                  })
                  .join('')}
                <button class="code-btn" data-mcp-tools-none="${escapeHtml(cfg.id)}">Żadne</button>
                <button class="code-btn" data-mcp-save-preset="${escapeHtml(cfg.id)}" title="Zapisz aktualnie zaznaczone narzędzia jako własny preset">+ Zapisz preset</button>
              </div>
            </div>
            <div class="tool-checklist">
              ${st.tools
                .map((t) => {
                  const checked =
                    cfg.enabledTools === null ||
                    cfg.enabledTools === undefined ||
                    cfg.enabledTools.includes(t.name);
                  return `
                  <label class="tool-check-item" title="${escapeHtml(t.description)}">
                    <input type="checkbox" data-mcp-tool-server="${escapeHtml(cfg.id)}" data-mcp-tool-name="${escapeHtml(t.name)}" ${checked ? 'checked' : ''} />
                    <span>
                      <code>${escapeHtml(t.name)}</code>
                      <small style="display:block;color:var(--muted)">~${t.estimatedTokens} tok</small>
                    </span>
                  </label>
                `;
                })
                .join('')}
            </div>
          `
              : `<div style="font-size:12px;color:var(--muted)">${
                  st.status === 'connecting'
                    ? 'Łączenie z serwerem MCP...'
                    : 'Włącz serwer i kliknij Połącz, aby załadować listę narzędzi.'
                }</div>`
          }
        </div>
      `;
    })
    .join('');

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Serwery MCP i wybór narzędzi</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;">
            <span style="font-size:12px;color:var(--muted)">
              Włączaj tylko potrzebne serwery i narzędzia, aby oszczędzać kontekst i czas odpowiedzi.
            </span>
            <button class="btn" data-action="import-cline-mcp">Importuj z Cline</button>
          </div>
          ${serversHtml || '<div style="color:var(--muted);font-size:12.5px;">Brak skonfigurowanych serwerów MCP.</div>'}
          <div class="card-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <span class="section-label">Dodaj serwer MCP (stdio)</span>
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button class="code-btn" data-mcp-template="blender">Szablon: Blender Lab</button>
                <button class="code-btn" data-mcp-template="roblox">Szablon: Roblox Studio</button>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label>ID serwera</label>
                <input id="mcp-new-id" placeholder="np. roblox" />
              </div>
              <div class="field">
                <label>Komenda</label>
                <input id="mcp-new-cmd" placeholder="uv / npx / node" />
              </div>
              <div class="field full">
                <label>Argumenty (po jednym w linii)</label>
                <textarea id="mcp-new-args" rows="3" placeholder="-y&#10;robloxstudio-mcp"></textarea>
              </div>
            </div>
            <div style="display:flex;justify-content:flex-end;">
              <button class="btn primary" data-action="add-mcp-server">Zapisz serwer</button>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn primary" data-close-modal="true">Gotowe</button>
        </div>
      </div>
    </div>
  `;
}

export function renderPromptModal(appState: StateSnapshot | null): string {
  if (!appState) return '';
  const promptText = appState.defaultSystemPrompt;
  const estTok = Math.ceil(promptText.length / 3.6);

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Globalny System Prompt</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <div style="font-size:12px;color:var(--muted);">
            Ten prompt działa domyślnie we wszystkich rozmowach. Aby ustawić osobny prompt tylko dla bieżącej konwersacji, użyj przycisku <strong>Prompt czatu</strong> na dole obok <em>Pliki i Terminal</em>.
          </div>
          <div class="field">
            <label>Treść globalnej instrukcji (~${estTok} tokenów)</label>
            <textarea id="sys-prompt-ta" rows="10">${escapeHtml(promptText)}</textarea>
          </div>
          <label style="display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--fg-soft);cursor:pointer;">
            <input type="checkbox" id="toggle-auto-rules" ${appState.autoLoadProjectRules ? 'checked' : ''} />
            <span>Automatycznie dołączaj zasady projektu z <code>.blokrules</code> / <code>BLOK.md</code> / <code>CLAUDE.md</code>
            ${appState.projectRulesFile ? `<span style="color:var(--accent-bright)">(wykryto: ${escapeHtml(appState.projectRulesFile)})</span>` : ''}</span>
          </label>
        </div>
        <div class="modal-footer">
          <button class="btn" data-close-modal="true">Anuluj</button>
          <button class="btn primary" data-action="save-prompt-default">Zapisz globalny</button>
        </div>
      </div>
    </div>
  `;
}

export function renderChatPromptPopover(
  appState: StateSnapshot | null,
  isOpen: boolean,
  draft: string
): string {
  if (!isOpen || !appState) return '';
  const estTok = Math.ceil(draft.length / 3.6);
  return `
    <div class="chat-prompt-popover" id="chat-prompt-popover">
      <div class="chat-prompt-head">
        <span class="chat-prompt-title">Prompt tego czatu</span>
        <span class="chat-prompt-badge">Globalny bez zmian</span>
        <button class="btn ghost" data-action="close-chat-prompt" style="padding:2px 4px;">${IC.x}</button>
      </div>
      <textarea
        id="chat-prompt-ta"
        class="chat-prompt-ta"
        placeholder="Wpisz własne instrukcje tylko dla tej rozmowy... (zostaw puste, aby użyć globalnego promptu)"
      >${escapeHtml(draft)}</textarea>
      <div class="chat-prompt-footer">
        <button class="btn" data-action="clear-chat-prompt">Użyj globalnego</button>
        <span style="font-size:11px;font-family:var(--mono);color:var(--muted)">${draft.trim() ? `~${estTok} tok` : 'globalny'}</span>
        <button class="btn primary" data-action="save-chat-prompt">Zapisz dla czatu</button>
      </div>
    </div>
  `;
}

export function renderObsidianModal(appState: StateSnapshot | null): string {
  if (!appState) return '';
  const defaultTitle = appState.activeSession.title || 'Notatka z Blok-Chat';
  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal" style="max-width:580px;">
        <div class="modal-header">
          <span>Zapisz do Obsidiana</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <div class="field">
            <label>Folder docelowy w vaultcie Obsidiana</label>
            <input id="obs-dir" value="${escapeHtml(appState.obsidianExportDir)}" placeholder="C:\\Users\\TwojaNazwa\\ObsidianVault\\Projekty" />
          </div>
          <div class="field">
            <label>Nazwa notatki (bez .md)</label>
            <input id="obs-title" value="${escapeHtml(defaultTitle)}" />
          </div>
          <div class="field">
            <label>Tagi (oddzielone przecinkiem, małe litery bez polskich znaków)</label>
            <input id="obs-tags" value="projekt, notatka, ai" />
          </div>
        </div>
        <div class="modal-footer" style="justify-content:space-between;flex-wrap:wrap;">
          <button class="btn" data-action="obsidian-save-full">Zapisz pełną rozmowę</button>
          <div style="display:flex;gap:8px;">
            <button class="btn" data-close-modal="true">Anuluj</button>
            <button class="btn primary" data-action="obsidian-save-summary">Streść AI i zapisz</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function getAllSessionImages(
  appState: StateSnapshot | null
): ImageAttachment[] {
  if (!appState) return [];
  const all: ImageAttachment[] = [];
  const seen = new Set<string>();
  for (const m of appState.activeSession.messages) {
    for (const img of m.images || []) {
      if (!seen.has(img.id)) {
        seen.add(img.id);
        all.push(img);
      }
    }
    for (const tc of m.toolCalls || []) {
      for (const img of tc.images || []) {
        if (!seen.has(img.id)) {
          seen.add(img.id);
          all.push(img);
        }
      }
    }
  }
  return all;
}

export function renderLightboxModal(
  appState: StateSnapshot | null,
  lb: LightboxViewState
): string {
  if (!lb.image) return '';
  const allImgs = getAllSessionImages(appState);
  const canCompare = allImgs.length >= 2;
  const leftImg =
    allImgs.find((i) => i.id === lb.compareLeftId) ||
    allImgs[Math.max(0, allImgs.length - 2)] ||
    lb.image;
  const rightImg =
    allImgs.find((i) => i.id === lb.compareRightId) ||
    allImgs[allImgs.length - 1] ||
    lb.image;

  return `
    <div class="lightbox-backdrop" data-close-lightbox="true">
      <div class="lightbox-toolbar" data-lightbox-keep="true">
        ${
          canCompare
            ? `<button class="btn ${lb.compareMode ? 'primary' : ''}" data-action="toggle-lightbox-compare">Porównaj (Przed / Po)</button>`
            : ''
        }
        ${
          canCompare && lb.compareMode
            ? `
          <select id="cmp-left-sel" class="perm-select" title="Obraz Przed (lewa strona)">
            ${allImgs.map((img, i) => `<option value="${escapeHtml(img.id)}" ${img.id === leftImg.id ? 'selected' : ''}>Przed #${i + 1}: ${escapeHtml(img.name)}</option>`).join('')}
          </select>
          <select id="cmp-right-sel" class="perm-select" title="Obraz Po (prawa strona)">
            ${allImgs.map((img, i) => `<option value="${escapeHtml(img.id)}" ${img.id === rightImg.id ? 'selected' : ''}>Po #${i + 1}: ${escapeHtml(img.name)}</option>`).join('')}
          </select>
        `
            : `<span style="font-size:12px;font-family:var(--mono);color:var(--fg-soft)">${escapeHtml(lb.image.name)}</span>`
        }
        <button class="btn ghost" data-action="close-lightbox-btn">${IC.x}</button>
      </div>

      <div class="lightbox-stage" data-lightbox-keep="true">
        ${
          canCompare && lb.compareMode
            ? `
          <div class="compare-wrap">
            <img src="${sanitizeImageSrc(rightImg.dataUrl)}" alt="${escapeHtml(rightImg.name)}" />
            <div class="compare-overlay" id="compare-overlay" style="clip-path: inset(0 ${100 - lb.sliderPct}% 0 0);">
              <img src="${sanitizeImageSrc(leftImg.dataUrl)}" alt="${escapeHtml(leftImg.name)}" />
            </div>
            <div class="compare-divider" id="compare-divider" style="left:${lb.sliderPct}%"></div>
            <div class="compare-handle" id="compare-handle" style="left:${lb.sliderPct}%">↔</div>
            <span class="compare-tag left">Przed</span>
            <span class="compare-tag right">Po</span>
            <input id="compare-range" class="compare-range" type="range" min="0" max="100" value="${lb.sliderPct}" />
          </div>
        `
            : `<img class="lightbox-single-img" src="${sanitizeImageSrc(lb.image.dataUrl)}" alt="${escapeHtml(lb.image.name)}" data-action="close-lightbox-btn" />`
        }
      </div>

      <div class="lightbox-caption">
        ${
          canCompare && lb.compareMode
            ? `Przeciągnij suwak, aby porównać: ${escapeHtml(leftImg.name)} vs ${escapeHtml(rightImg.name)}`
            : `${escapeHtml(lb.image.name)}${lb.image.sourcePath ? ` — ${escapeHtml(lb.image.sourcePath)}` : ''}`
        }
      </div>
    </div>
  `;
}

export function renderGroupedModelOptions(
  providers: StateSnapshot['providers'],
  activeModelKey: string
): string {
  const enabledProviders = providers.filter(
    (p) => p.enabled && p.models.length > 0
  );
  if (enabledProviders.length === 0) {
    return `<option value="">Brak włączonych dostawców — kliknij Ustawienia</option>`;
  }
  return enabledProviders
    .map(
      (p) => `
      <optgroup label="${escapeHtml(p.vendorLabel)} (${p.models.length})">
        ${p.models
          .map(
            (m: CatalogModel) =>
              `<option value="${escapeHtml(m.key)}" ${m.key === activeModelKey ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
          )
          .join('')}
      </optgroup>
    `
    )
    .join('');
}
