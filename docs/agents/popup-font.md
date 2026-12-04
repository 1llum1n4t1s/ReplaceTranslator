# popup フォント

- MV3 拡張は CSP・プライバシー・審査の都合で外部 CDN フォントを使えない。IBM Plex Sans JP のフル TTF を `pyftsubset` で必要範囲（Latin/かな/漢字 U+4E00-9FFF/記号）だけサブセット化する。
- OFL の Reserved Font Name 条件に従い内部名を `Replace Translator Sans JP` にした woff2 を `src/popup/fonts/` に同梱し、`@font-face` で `'self'` から読む（400/600。700 と 500 は使わない）。`popup.css` の `--display`/`--sans` の先頭に指定する。明朝は使わない。
- 作り直しコマンド: `uvx --from "fonttools[woff]==4.68.0" pyftsubset <IBMPlexSansJP-*.ttf> --unicodes=... --flavor=woff2`。入力版・hash・subset 契約は `src/popup/fonts/README.md`。
