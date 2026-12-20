# 依存の復元と脆弱性対応

- 依存の固定復元は `bun run deps` を使う。lock 欠落・破損を拒否し、`[run] bun=true` 経由で依存の postinstall まで Bun で実行する。Node.js がある PC でも通常の `bun install` の直接実行へ戻さない。
- 依存更新は通常の Dependabot PR で受け、Dependency validation で検証する。ローカルの `bun audit` で lock 全体を監査できる。検証を通った Dependabot PR は `.github/workflows/dependabot-auto-merge.yml`（verify → merge ジョブ）が自動マージする。`overrides`・`patchedDependencies`・`trustedDependencies`・`workspaces`・`patches` を変える PR は保留されるので手動で確認する。それ以外の依存の自動修正は行わない。
- 暫定修正: minimatch は 11.0.8 以降、multimatch は named import 対応の 8 系、web-ext → @devicefarmer/adbkit が exact 固定する node-forge は 1.4.5 以降（2 未満）、cross-spawn は 7.1.2 以降、semver は 7.8.6 以降、addons-linter → cheerio 経由の css-what は 8.1.0 以降、adm-zip は 0.6.1 以降（1 未満）、js-yaml は 4.3.2 以降（5 未満）、undici は 7.28.0 以降（9 未満）へ override する。
- ESLint 設定の ESM 経路は @eslint/eslintrc@3.3.7 と @eslint/config-array@0.21.2 の最小 import patch で互換性を保つ。web-ext の FileFilter は 10.10.0 から本体が Windows で windowsPathsNoEscape を指定するため patch しない。除外の維持は `test:dependencies` で確かめる。
- CVE-2026-93753（GHSA-gcqx-w48m-w2h4）の deepmerge 4.3.1 は公式修正版が未公開のため、`patches/deepmerge@4.3.1.patch` で戻り値への書込みを own データ属性にし、`__proto__` 経由の prototype 汚染を防ぐ。Bun 標準の patchedDependencies で適用し、公式修正版の採用時に patch の要否を再確認する。
- `bun run test:dependencies` で web-ext → addons-linter の実解決先の攻撃入力と通常 API を検証する。
- バージョンベースの `bun audit` 警告は残るため、警告を除外したり成功扱いにしない。
- `src/shared/` の共通問い合わせ JS 2本・CSS 3本は exact 固定した `@kagayoi/support-extension` の逐語コピー。直接編集せず、依存を上げて `bun --bun run sync:support` で同期し、`--check` で一致を検証する。
