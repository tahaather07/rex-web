# Third-Party Notices

Rex Web includes or builds upon the following third-party open-source software and assets:

## ghostty-web & ghostty-vt.wasm
- **License:** MIT License
- **Usage:** WebAssembly terminal emulator and VT parser (`frontend/public/ghostty-vt.wasm` and the `ghostty-web` npm package).

## Ghostty / libghostty
- **Copyright:** Mitchell Hashimoto and Ghostty contributors
- **License:** MIT License
- **Usage:** Underlying terminal emulation engine compiled into `ghostty-vt.wasm` via `ghostty-web`.

## Nerd Fonts (`SymbolsNerdFontMono-Regular.woff2`)
- **Source:** https://github.com/ryanoasis/nerd-fonts (v3.2.1, "Symbols Only" font converted from TTF to WOFF2)
- **License:** MIT License (with bundled icon sets carrying their own permissive licenses; see `frontend/public/fonts/LICENSE-NerdFonts.txt`)
- **Usage:** Self-hosted powerline and devicon glyph fallback for terminal rendering (`frontend/public/fonts/SymbolsNerdFontMono-Regular.woff2`).

## React & React DOM
- **Copyright:** Meta Platforms, Inc. and affiliates
- **License:** MIT License
- **Usage:** Frontend UI framework (`react`, `react-dom`).

## Motion
- **Copyright:** Framer B.V. / Motion Division
- **License:** MIT License
- **Usage:** Pane layout and UI presence animations (`motion`).

## lucide-react
- **Copyright:** Lucide Contributors
- **License:** ISC License
- **Usage:** UI icons (`lucide-react`).

## Inter & JetBrains Mono Fonts
- **License:** SIL Open Font License 1.1 (OFL-1.1)
- **Usage:** UI and monospace terminal typography loaded via Google Fonts (`Inter`, `JetBrains Mono`).
