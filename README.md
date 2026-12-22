# Code Hop

IDE-like `Ctrl+Click` (`Cmd+Click` on macOS) code navigation browser extension built with **TypeScript** and **WXT**.

Currently supports **Java**, **Kotlin**, **TypeScript**, **JavaScript**, and **Python** source files on **GitHub** and **Bitbucket Cloud** (`bitbucket.org`) in **Firefox** and Chromium browsers, with a modular architecture designed to expand to GitLab and additional programming languages.

## Features

- **Package Root Inference**: Infers the repository's Java source root (e.g., `src/main/java` or `module/src/main/java`) directly from the viewed file's URL path and `package` declaration.
- **Scoped Import Indexing**: Only fetches and indexes files directly imported by the currently viewed `.java` file (plus on-demand lookup for same-package and wildcard-imported types), avoiding whole-repository indexing overhead and API rate limits.
- **Lightweight Custom Java Parser**: Zero-dependency tokenizer/parser that strips comments and string/text-block literals while preserving exact line offsets (`#L<line>`) and extracts:
  - `package` and `import` / `import static` declarations
  - `class`, `interface`, `enum` (with enum constants), `record` (with record components), and `@interface` declarations
  - Methods, constructors, fields, method parameters, and local variable declarations (`Type var = ...`, `var x = new Type()`, `for (Type item : list)`, `catch (Ex e)`)
- **Go-to-Definition Navigation**:
  - `Ctrl+Hover` (`Cmd+Hover` on macOS) highlights resolvable symbols and shows a tooltip with the target file and line number.
  - `Ctrl+Click` (`Cmd+Click` on macOS) navigates in the **same tab** to the target file and `#L<line>` anchor (or scrolls smoothly if the definition is in the current file).

## Project Structure

- `entrypoints/`
  - `background.ts`: Background script that fetches raw files from `raw.githubusercontent.com` and `bitbucket.org` with an in-memory LRU cache.
  - `content.ts`: Content script matching GitHub and Bitbucket pages and wiring up `IndexManager` and `NavigationController`.
- `src/core/`
  - `types.ts`: Core interfaces (`LanguageAnalyzer`, `CodeHostAdapter`, `ParsedFile`, `SymbolDefinition`, `NavigationTarget`).
  - `indexManager.ts`: Scoped indexing of the current file + direct imports and symbol resolution engine.
- `src/languages/`
  - `java/`: Custom Java parser, analyzer, and Gradle/Maven multi-module discovery.
  - `kotlin/`: Custom Kotlin parser and analyzer (supporting `.kt`/`.kts`, Kotlin-to-Java interop, and Gradle/Maven multi-module discovery).
  - `jsts/`: Custom TypeScript and JavaScript parser and analyzers (supporting `.ts`/`.tsx`/`.js`/`.jsx`/`.mts`/`.mjs`/`.cjs`, relative imports with extension & `/index` probing, ES modules, and CommonJS `require`).
  - `python/`: Custom indentation-aware Python parser and analyzer (supporting `.py`/`.pyi`, relative & absolute imports, `src/` and flat layouts, `__init__.py` packages, `self`/`cls`/`super()`, type annotations, and class/Protocol/Enum subtype search).
- `src/platforms/bitbucket/`
  - `bitbucketAdapter.ts`: Bitbucket Cloud implementation of `CodeHostAdapter` (`/src/` & `/raw/` URL handling, `#lines-N` anchors, and Monaco editor DOM mapping).
- `src/platforms/github/`
  - `githubAdapter.ts`: GitHub implementation of `CodeHostAdapter` (blob/raw URL handling and GitHub React/classic DOM extraction).
- `src/ui/`
  - `domPosition.ts`: Resolves line and character offsets under the mouse cursor.
  - `navigationController.ts`: Manages `Ctrl+Hover` tooltips/highlights and `Ctrl+Click` navigation.
- `tests/`: Unit and JSDOM integration tests (`vitest`).

## Development & Building

A single Chromium Manifest V3 build (`.output/chrome-mv3`) works across **Google Chrome, Brave, Microsoft Edge, Opera, Vivaldi**, and other Chromium-based browsers.

```bash
# Install dependencies
npm install

# Run unit and integration tests
npm test

# Type-check with TypeScript
npm run compile

# Build the production Firefox extension (outputs to .output/firefox-mv2)
npm run build

# Build the production Chromium extension for Chrome, Brave, Edge, etc. (outputs to .output/chrome-mv3)
npm run build:chrome

# Build both Firefox and Chromium extensions
npm run build:all

# Start WXT development mode
npm run dev         # Firefox
npm run dev:chrome  # Google Chrome
npm run dev:brave   # Brave (auto-detects Brave binary, or set BRAVE_BINARY=/path/to/brave)
```

### Loading in Chrome / Brave (Chromium) Manually

1. Run `npm run build:chrome`.
2. Open `chrome://extensions` (Google Chrome) or `brave://extensions` (Brave).
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `.output/chrome-mv3` directory.
5. Open any `.java` file in a GitHub repository, hold `Ctrl` (or `Cmd`), hover over an import, type, method call, or field, and click to jump to its definition.

### Loading in Firefox Manually

1. Run `npm run build`.
2. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on...** and select `.output/firefox-mv2/manifest.json`.
4. Open any `.java` file in a GitHub repository, hold `Ctrl` (or `Cmd`), hover over an import, type, method call, or field, and click to jump to its definition.
