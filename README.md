# Blok-Chat

<p align="center">
  <img src="media/icon.png" alt="Blok-Chat Logo" width="128" />
</p>

Lekka, szybka wtyczka AI do **Visual Studio Code**, działająca jako normalna karta w głównym panelu edytora (lub w podziale Split obok kodu). Zbudowana z myślą o lokalnych modelach (**Qwen / llama.cpp / LM Studio / Ollama**) oraz płatnych API (**Anthropic Claude**, **Google Gemini**, **OpenRouter**, **OpenAI**) — z obsługą serwerów **MCP** (m.in. Blender, Roblox Studio) i opcjonalnym agentem do edycji wielu plików oraz komend w terminalu.

---

## Główne funkcje

- **Karta w środku edytora lub obok kodu (Split)** — `Ctrl + Shift + L` (środek) / `Ctrl + Alt + L` (obok kodu), z zachowaniem stanu przy przełączaniu kart.
- **Live katalog najnowszych modeli** — wybierasz dostawców (**Lokalny**, **Anthropic**, **Google**, **OpenRouter**, **OpenAI**), a lista modeli synchronizuje się na żywo. Klucze API zapisywane są bezpiecznie w `SecretStorage` VS Code.
- **Szybki wybór poziomu myślenia** — `Thinking: Off / Low / Medium / High / Max` bezpośrednio obok listy modeli + rozwijany blok `Thinking` na żywo (`reasoning_content`, Extended Thinking, myśli Gemini, tagi `<think>`).
- **Parametry generowania tylko dla modeli lokalnych** — suwaki `Temperature`, `Top-p`, `Top-k` oraz `Max output tokens` (puste = `MAX`, bez sztucznego ucinania). Płatne API działają na swoich natywnych ustawieniach domyślnych.
- **Opcjonalny tryb Agenta (`Pliki i Terminal`) + 3 poziomy permisji:**
  - 7 lekkich narzędzi projektu (`list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `delete_file`, `run_command`), wyłączane jednym kliknięciem (0 tokenów narzutu w trybie czystego czatu).
  - Respektowanie otwartych (niezapisanych) buforów w edytorze VS Code, 3-stopniowy matcher edycji w `ws__edit_file` (odporny na białe znaki i przesunięcia wcięć) oraz ochrona przed ucieczką przez symlinki/NTFS Junction.
  - Permisje: **Pytaj o wszystko**, **Tylko ważne** *(domyślny)*, **Bypass (Auto)**.
  - **Checkpointy („Cofnij zmiany”)** — 1 kliknięciem przywracasz pliki sprzed odpowiedzi modelu.
  - **Pionowa oś kroków (Timeline)** — kolejne kroki, komentarze modelu, kolorowy inline Diff i klikalne ścieżki plików układają się chronologicznie jeden pod drugim.
- **Serwery MCP (Blender, Roblox Studio i inne)** — przełączanie całych serwerów oraz pojedynczych narzędzi, gotowe i własne **presety narzędzi MCP** (Blender: *Podstawowe / Modelowanie / Shading & Render*; Roblox: *Explorer & Luau / Tylko odczyt* + `+ Zapisz preset`), import z Cline, obsługa `.cmd`/`.bat` na Windowsie (`npx`, `uvx`), podgląd renderów z Blendera w **Lightboxie** z **suwakiem porównania Przed / Po** oraz przycisk `Blender` (0 tokenów, `render_viewport_to_path`).
- **Oszczędność tokenów i szybkie API** — **Tool Output Folding** (automatyczne składanie starszych wyników narzędzi poza gorącym ogonem bez wywoływania LLM), **Anthropic Prompt Caching** (`cache_control: ephemeral`), sanityzacja schematów FastMCP dla Google Gemini, odzyskiwanie prefillowanego `<think>` dla lokalnego Qwena oraz lekkie URI `vscode-webview-resource:` zamiast base64 w Webview.
- **Lokalne rozpoznawanie mowy (Speech-to-Text, 0 MB VRAM)** — przycisk mikrofonu obok `Wyślij` lub skrót `Ctrl + Shift + M`. Nagrywa natywnie przez Windows (`winmm.dll`, bez `ffmpeg`), transkrybuje lokalnie na CPU przez `uv` + `faster-whisper` (`base` / `small` / `medium` / `large-v3-turbo`, język `PL` / `EN` / `Auto`) i natychmiast zamyka proces po zakończeniu — zero procesów w tle, zero zużycia VRAM.
- **Prawdziwa kompresja kontekstu (`/compact` i `/compact <wskazówka>`)** — analizuje załączniki, dotknięte pliki, diffy edycji i wyniki narzędzi, buduje ustrukturyzowany 5-sekcyjny handover pamięci sesji, zachowuje ostatnie 2 tury („gorący ogon”), zostawia starsze wiadomości w zwijanym archiwum nad linią podziału i pozwala ręcznie edytować zapisaną pamięć.
- **Komfort kodowania** — wzmianki `@plik`, **`@folder/`** i **`@git-diff`**, załączanie zaznaczenia (`Ctrl + Shift + K`), aktywnego pliku, błędów (*Problems*), wklejanie zrzutów ekranu (`Ctrl + V`), osobny **`Prompt czatu`** na dolnym pasku (niezależny od globalnego), kolejka wiadomości (Queue), auto-wczytywanie `.blokrules` / `BLOK.md` / `CLAUDE.md`, bezpieczny `Diff` (ostrzeżenie przed nadpisaniem ręcznych zmian), `Kopiuj / Wstaw / Nowy plik`, eksport do Markdown i **Obsidiana**.
- **Pancerna historia rozmów i statystyki** — osobny plik na każdy czat (`sessions/`), obrazy zapisywane binarnie w `media/`, zapis atomowy, statystyki per odpowiedź (`in/out/tok`, `TTFT`, `tok/s`, `$`) oraz zużycie `5h` i `7d` z rozbiciem per model.

---

## Instalacja z GitHuba

### Metoda 1: Gotowy pakiet `.vsix` z GitHub Releases *(najprostsza)*

> Wymagany **Visual Studio Code 1.85+** (nie wymaga Node.js).

1. Wejdź w zakładkę **[Releases](../../releases)** po prawej stronie tego repozytorium i pobierz najnowszy plik `blok-chat-x.x.x.vsix`.
2. Zainstaluj go w VS Code jednym z dwóch sposobów:
   - **Przez terminal (PowerShell / Bash):**
     ```bash
     code --install-extension blok-chat-1.7.0.vsix
     ```
   - **Przez interfejs VS Code:**
     1. Otwórz zakładkę **Extensions** (`Ctrl + Shift + X`).
     2. Kliknij ikonę **`...`** w prawym górnym rogu panelu Extensions.
     3. Wybierz **Install from VSIX...** i wskaż pobrany plik `.vsix`.
3. Zrestartuj okno VS Code (`Ctrl + Shift + P` → `Reload Window`) i uruchom czat skrótem **`Ctrl + Shift + L`** lub przyciskiem **`Blok-Chat`** na dolnym pasku stanu.

---

### Metoda 2: Instalacja ze źródeł (dla deweloperów / z szybkimi aktualizacjami)

> Wymagane: **Node.js 20+**, **npm**, **Git** oraz **VS Code 1.85+**.

1. Sklonuj repozytorium i zainstaluj zależności:
   ```bash
   git clone https://github.com/KacperBlok1/blok-chat.git
   cd blok-chat
   npm install
   ```

2. Wybierz sposób instalacji:

   - **Wariant A — zbuduj i zainstaluj jako `.vsix`:**
     ```bash
     npm run package
     code --install-extension blok-chat-*.vsix
     ```

   - **Wariant B — podpięcie na żywo (po każdym `git pull && npm run build` wystarczy `Reload Window` w VS Code):**
     ```bash
     npm run build
     ```
     - **Windows (PowerShell):**
       ```powershell
       New-Item -ItemType Junction -Path "$env:USERPROFILE\.vscode\extensions\blok-local.blok-chat" -Target (Get-Location).Path
       ```
     - **macOS / Linux:**
       ```bash
       ln -s "$(pwd)" "$HOME/.vscode/extensions/blok-local.blok-chat"
       ```

3. W VS Code uruchom **`Ctrl + Shift + P` → `Reload Window`**.

---

## Pierwsza konfiguracja

1. Otwórz **Blok-Chat** (`Ctrl + Shift + L`).
2. Kliknij przycisk **`Modele`** w prawym górnym rogu:
   - **Lokalny model (Qwen / llama.cpp / LM Studio / Ollama):** domyślny `Base URL` to `http://localhost:8080/v1` (możesz zmienić np. na `http://localhost:1234/v1` dla LM Studio) — kliknij **Zapisz i zaciągnij**, a lista modeli pobierze się automatycznie z `/v1/models`.
   - **Anthropic / Google Gemini / OpenRouter / OpenAI:** włącz wybranych dostawców, wklej klucz API i kliknij **Zapisz i zaciągnij**.
3. *(Opcjonalnie)* Kliknij **`MCP`** w górnym pasku, aby podpiąć serwery MCP (np. oficjalny Blender Lab MCP dla Blendera 5.1+, Roblox Studio MCP lub zaimportować konfigurację z Cline).

---

## Skróty klawiszowe i komendy

| Skrót / Komenda | Działanie |
| --- | --- |
| `Ctrl + Shift + L` | Otwórz Blok-Chat jako kartę na środku edytora |
| `Ctrl + Alt + L` | Otwórz Blok-Chat obok aktywnego kodu (Split) |
| `Ctrl + Shift + K` | Wyślij zaznaczony fragment kodu do czatu |
| `Ctrl + Shift + M` | Rozpocznij / zakończ dyktowanie głosowe (lokalny Speech-to-Text) |
| `@plik`, `@folder/`, `@git-diff` | Szybkie załączanie pliku, drzewa katalogu lub bieżącego `git status + git diff` |
| `Ctrl + V` (w polu czatu) | Wklej zrzut ekranu jako załącznik obrazu |
| `/compact [wskazówka]` | Skompresuj starszą historię do 5-sekcyjnego handoveru (z zachowaniem ostatnich tur i archiwum) |
| `/clear` | Rozpocznij nową rozmowę |

---

## Rozwój projektu

```bash
npm run typecheck   # sprawdzenie typów TypeScript
npm run build       # budowa dist/extension.js, dist/webview.js, dist/webview.css
npm run watch       # budowa ciągła przy zmianach
npm run package     # budowa + spakowanie pliku .vsix
```

## Licencja

MIT — szczegóły w pliku [LICENSE](LICENSE).
