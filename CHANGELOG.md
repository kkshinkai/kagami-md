# Changelog

## 0.0.0-alpha.9

- Render inline and block formulas with `KagamiMD.Formula`.
- Load custom TextMate grammars on demand for formulas and code blocks.
- Support tags and wiki links as YAML front matter values.
- Report whether block syntax is pending with `isPending()` and `onDidChangePending`.

## 0.0.0-alpha.8

- Fix bugs and improve stability.

## 0.0.0-alpha.7

- Improve the performance and reliability of link reference and footnote updates in large documents.

## 0.0.0-alpha.6

- Redesign the public API of `KagamiMD`, `KagamiState`, and the widgets around direct constructors, `onDidChangeContent`, pure-JSON events and commands, `KagamiWidgets`, and `@llvkagami/lifecycle` and `@llvkagami/event` (`dispose()` / `isDisposed()`).
- Support opening Markdown links, GFM links, `[[wikilink]]` page links, and `#tag` tags on click with `click` options (`'none' | 'click' | 'mod-click'`) and `onDidClickReference`.
- Treat `U+FEFF` at document start as an ordinary character instead of stripping a byte order mark; input `\r\n` and `\r` still normalize silently to `\n`.
- Add boundary association (`assoc`) to `sourceToEditor` and `editorToSource` for accurate range conversion.
- Fix location mapping and WebKit flow capsule height in YAML front matter.

## 0.0.0-alpha.5

- Redesign YAML front matter around inline flow capsules, indexed block sequences, structured selection and editing, and YAML code block transfer.
- Fix inline delimiter flicker on double-click.

## 0.0.0-alpha.4

- Splice and reread surviving source when deleting or typing over a selection across structured block or field boundaries.

## 0.0.0-alpha.3

- Redesign the public API of `KagamiMD` and `KagamiMD.State` around instance methods, `onDid*` events, and provider registrations.
- Make tags (`#tag`) and wikilinks (`[[wikilink]]`) opt-in via the `tag` and `wikilink` options.
- Add CJK-friendly inline delimiter parsing (`cjkFriendly`, enabled by default) and make custom text selection rendering opt-in (`drawnSelection`, disabled by default).
- Join compatible blocks directly on `Backspace` and `Delete` across block and container boundaries.

## 0.0.0-alpha.2

- Tags are redesigned in the common nested form, `#tag` and `#tag/sub`. The paired form `#a b#`, a tag with spaces closed by a second `#`, is removed: it was convenient, but no tool other than Bear reads it, so it was not needed and was not compatible. `#a b#` now reads as the tag `a` followed by the text ` b#`.
- Kagami used to write a zero-width space (`U+200B`) into the Markdown wherever it was needed to keep an empty paragraph or the spaces that begin a text. New settings let you give up that fidelity to avoid the zero-width spaces: `keepEmptyParagraph`, `keepEmptySetextHeading` and `keepStartingSpaceOrTab`. By default, empty paragraphs at the end of the document are no longer written.

## 0.0.0-alpha.1

- The first release.
