# KagamiMD

KagamiMD is an open-source JavaScript library providing a block-based, live-preview Markdown editor component for the web, built on [ProseMirror](https://prosemirror.net/) and [CodeMirror](https://codemirror.net/). Block structure is edited as a tree while inline content stays plain Markdown source, with delimiters that collapse into live-formatted text and expand in place when the cursor moves inside. Untouched blocks keep their original spelling.

Visit the [website](https://kagamimd.net/), read the [documentation](https://kagamimd.net/docs/), or try it in the [playground](https://kagamimd.net/try/).

## Install

Pre-release builds are published on npm under the `alpha` tag:

```sh
npm install kagami-md@alpha
```

KagamiMD is currently in early alpha and not yet ready for production use. Pin an exact version if you use it. Public interfaces remain unstable and may lack needed extension points. Projects that depend on KagamiMD should fork the repository and maintain a vendored copy.

## Use

```ts
import { KagamiMD, KagamiWidgets } from 'kagami-md';
import 'kagami-md/styles.css';

const parent = document.getElementById('editor')!;
const editor = new KagamiMD(parent, {
  markdown: '# Hello, KagamiMD!\n\nWrite **Markdown** here.\n',
});
const widgets = new KagamiWidgets(editor);

editor.onDidChangeContent(() => {
  console.log(editor.getMarkdown());
});
```

The `'kagami-md'` package provides the `KagamiMD` view component, the `KagamiState` document model, JSON-serializable commands and events, optional reference widgets, and the lifecycle and event primitives from `@llvkagami/lifecycle` and `@llvkagami/event`. A single stylesheet, `'kagami-md/styles.css'`, supplies the styles for the editor and its widgets. `KagamiWidgets` wires the included menus, code-block language picker, and inline completions out of the box, while custom UI layers can subscribe directly to the editor's events and commands. Call `widgets.dispose()` and `editor.dispose()` on teardown.

See [Quick start](https://kagamimd.net/docs/quick-start/) and the [System guide](https://kagamimd.net/docs/guide/) for details.

## Repository

Only the library source code is published in this repository, while the website, test suites, and internal design documents remain private. Bug reports are welcome on the [issue tracker](https://github.com/kkshinkai/kagami-md/issues), but pull requests are not accepted.

## License

KagamiMD is licensed under the [Mozilla Public License 2.0](LICENSE).

The MPL is a file-level copyleft license. KagamiMD may be used in open-source or proprietary projects. If a modified version of one of its files is distributed, that file stays under the MPL and its source must be made available, while other files in the application are unaffected.

Some files are derived from other projects and keep their notices. Each file header names its copyright holders and licenses in [SPDX](https://spdx.dev/) form, and the license texts are in [LICENSES](LICENSES):

- The parser, derived from [micromark](https://github.com/micromark/micromark), its extensions, and the `mdast-util-*` modules by Titus Wormer (MIT), with CJK rules from [markdown-cjk-friendly](https://github.com/tats-u/markdown-cjk-friendly) by Tatsunori Uchino (MIT).
- Character tables generated from the [Unicode Character Database](https://www.unicode.org/ucd/) (Unicode License v3) and [get-east-asian-width](https://github.com/sindresorhus/get-east-asian-width) by Sindre Sorhus (MIT).
- Part of the paste handling, derived from [prosemirror-view](https://github.com/ProseMirror/prosemirror-view) by Marijn Haverbeke (MIT).
- Icons derived from [Lucide](https://lucide.dev/) (ISC) and Feather (MIT).

The built package bundles `prosemirror-view`, `prosemirror-history`, and `prosemirror-tables`, with patches in [patches](patches), and its stylesheet includes KaTeX. Their licenses are listed in `dist/THIRD-PARTY-LICENSES.md`.
