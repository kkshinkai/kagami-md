/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { GrammarState, HighlighterCore, LanguageRegistration, ThemedTokenWithVariants } from 'shiki/core';
import { isCodeLanguage } from '../syntax/index.js';
import type { KagamiMD } from './editor.js';
import { GrammarLoader, type TextMateGrammar } from './textmate.js';

/** The browser's grammar bundle, loaded one language at a time. */
const grammars = [
  { id: 'javascript', label: 'JavaScript', aliases: ['js'], load: () => import('shiki/langs/javascript.mjs') },
  { id: 'typescript', label: 'TypeScript', aliases: ['ts'], load: () => import('shiki/langs/typescript.mjs') },
  { id: 'jsx', label: 'JSX', aliases: [], load: () => import('shiki/langs/jsx.mjs') },
  { id: 'tsx', label: 'TSX', aliases: [], load: () => import('shiki/langs/tsx.mjs') },
  { id: 'python', label: 'Python', aliases: ['py'], load: () => import('shiki/langs/python.mjs') },
  { id: 'rust', label: 'Rust', aliases: ['rs'], load: () => import('shiki/langs/rust.mjs') },
  { id: 'go', label: 'Go', aliases: ['golang'], load: () => import('shiki/langs/go.mjs') },
  { id: 'java', label: 'Java', aliases: [], load: () => import('shiki/langs/java.mjs') },
  { id: 'c', label: 'C', aliases: [], load: () => import('shiki/langs/c.mjs') },
  { id: 'cpp', label: 'C++', aliases: ['c++'], load: () => import('shiki/langs/cpp.mjs') },
  { id: 'csharp', label: 'C#', aliases: ['cs', 'c#'], load: () => import('shiki/langs/csharp.mjs') },
  { id: 'swift', label: 'Swift', aliases: [], load: () => import('shiki/langs/swift.mjs') },
  { id: 'kotlin', label: 'Kotlin', aliases: ['kt'], load: () => import('shiki/langs/kotlin.mjs') },
  { id: 'ruby', label: 'Ruby', aliases: ['rb'], load: () => import('shiki/langs/ruby.mjs') },
  { id: 'php', label: 'PHP', aliases: [], load: () => import('shiki/langs/php.mjs') },
  {
    id: 'shellscript',
    label: 'Shell',
    aliases: ['sh', 'bash', 'shell', 'zsh'],
    load: () => import('shiki/langs/shellscript.mjs'),
  },
  { id: 'html', label: 'HTML', aliases: [], load: () => import('shiki/langs/html.mjs') },
  { id: 'css', label: 'CSS', aliases: [], load: () => import('shiki/langs/css.mjs') },
  { id: 'json', label: 'JSON', aliases: [], load: () => import('shiki/langs/json.mjs') },
  { id: 'jsonc', label: 'JSON with comments', aliases: [], load: () => import('shiki/langs/jsonc.mjs') },
  { id: 'yaml', label: 'YAML', aliases: ['yml'], load: () => import('shiki/langs/yaml.mjs') },
  { id: 'toml', label: 'TOML', aliases: [], load: () => import('shiki/langs/toml.mjs') },
  { id: 'sql', label: 'SQL', aliases: [], load: () => import('shiki/langs/sql.mjs') },
  { id: 'markdown', label: 'Markdown', aliases: ['md'], load: () => import('shiki/langs/markdown.mjs') },
];

/** Resolved independently of the spelling in a fence. */
type LanguageSource =
  | { readonly type: 'plain'; }
  | { readonly type: 'built-in'; readonly id: string; }
  | { readonly type: 'custom'; readonly grammar: KagamiMD.GrammarSource; };

/** Only the picker choice can leave the view. */
interface Language {
  readonly choice: KagamiMD.CodeBlockLanguageChoice;
  readonly source: LanguageSource;
}

/** A view resolves each spelling once, before any grammar is loaded. */
export class CodeLanguages {
  static readonly builtIn = new CodeLanguages();
  readonly choices: readonly KagamiMD.CodeBlockLanguageChoice[];
  readonly dependencies: ReadonlyMap<string, KagamiMD.GrammarSource>;
  private readonly names = new Map<string, Language>();

  constructor(spec: KagamiMD.View.Spec = {}) {
    this.dependencies = new Map(Object.entries(spec.grammarDependencies ?? {}));
    // Register in reverse order so the first surviving spelling is also the picker value.
    for (const language of (spec.codeBlockLanguages ?? []).toReversed()) {
      const names = [language.value, ...language.aliases ?? []].filter(isCodeLanguage);
      this.register(names, language.label, { type: 'custom', grammar: language.grammar });
    }
    for (const grammar of grammars.toReversed()) {
      this.register([grammar.id, ...grammar.aliases], grammar.label, { type: 'built-in', id: grammar.id });
    }
    this.register(['', 'text', 'txt', 'plain', 'plaintext'], 'Plain text', { type: 'plain' });
    const choices = Array.from(new Set(this.names.values()), language => language.choice);
    choices.sort((a, b) => {
      if (!a.value) return -1;
      if (!b.value) return 1;
      return a.label.localeCompare(b.label);
    });
    this.choices = Object.freeze(choices);
  }

  /** A name or alias is claimed by its last registration. */
  private register(names: readonly string[], label: string, source: LanguageSource): void {
    let language: Language | undefined;
    for (const value of names) {
      const key = languageKey(value);
      if (this.names.has(key)) continue;
      language ??= { choice: Object.freeze({ value, label }), source };
      this.names.set(key, language);
    }
  }

  /** Look up the literal spelling without rewriting it. */
  get(name: string): Language | undefined {
    return this.names.get(languageKey(name));
  }
}

/** A fence may contain arbitrary Unicode, but only ASCII letters fold in language names. */
function languageKey(name: string): string {
  return name.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

/** Plain text and the standard languages are shared by all unconfigured views. */
export const codeBlockLanguages = CodeLanguages.builtIn.choices;
const builtInGrammars = new Map(grammars.map(grammar => [grammar.id, grammar]));

/** One view uses the same grammar for a code fence and a revealed formula. */
export interface Highlighter {
  highlight(text: string, language: string | null, signal?: AbortSignal, lines?: TokenLines): Promise<readonly Highlighter.Token[]>;
  formula(text: string, grammar: KagamiMD.GrammarSource, signal?: AbortSignal, lines?: TokenLines): Promise<readonly Highlighter.Token[]>;
  dispose(): void;
}

export namespace Highlighter {
  /** A range of UTF-16 offsets in a single body. */
  export interface Token {
    readonly from: number;
    readonly to: number;
    readonly style: string;
  }

  /** Share the fixed language bundle across live views. Host grammars belong to
   * their own view, even when two views declare the same scope. */
  export function acquire(languages: CodeLanguages = CodeLanguages.builtIn): Highlighter {
    const bundle = shared ??= new Bundle();
    bundle.references++;
    const custom = new HostGrammars(languages.dependencies);
    const queue = new PaintQueue();
    let released = false;

    return {
      highlight(text, language, signal, lines) {
        const source = language && languages.get(language)?.source;
        if (released || signal?.aborted || !text || !source) return Promise.resolve([]);
        switch (source.type) {
          case 'plain':
            return Promise.resolve([]);
          case 'custom':
            return queue.paint(text, custom.load(source.grammar), signal, lines);
          case 'built-in':
            return queue.paint(text, bundle.load(source.id), signal, lines);
        }
      },
      formula(text, grammar, signal, lines) {
        if (released || signal?.aborted || !text) return Promise.resolve([]);
        return queue.paint(text, custom.load(grammar), signal, lines);
      },
      dispose() {
        if (released) return;
        released = true;
        queue.dispose();
        custom.dispose();
        if (--bundle.references === 0) {
          bundle.dispose();
          shared = undefined;
        }
      },
    };
  }
}

/** A registered language is identified only within the registry that compiled it. */
interface LanguageHandle {
  readonly core: HighlighterCore;
  readonly name: string;
}

/** Subscribe once per grammar. An edit can release its old text immediately
 * even when the host never resolves the shared load. */
class PaintQueue {
  private readonly batches = new Map<Promise<LanguageHandle>, Set<(handle: LanguageHandle | null) => void>>();

  paint(text: string, ready: Promise<LanguageHandle>, signal?: AbortSignal, lines?: TokenLines): Promise<readonly Highlighter.Token[]> {
    const batch = this.batch(ready);
    return new Promise(resolve => {
      const cancel = () => {
        batch.delete(finish);
        resolve([]);
      };
      const finish = (handle: LanguageHandle | null) => {
        signal?.removeEventListener('abort', cancel);
        if (!handle) {
          lines?.clear();
          resolve([]);
          return;
        }
        try {
          resolve(lines ? lines.read(text, handle) : tokenize(text, handle));
        } catch {
          // A tokenization failure affects this body alone.
          lines?.clear();
          resolve([]);
        }
      };
      batch.add(finish);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  /** The grammar's completion callbacks capture only the live batch. */
  private batch(ready: Promise<LanguageHandle>): Set<(handle: LanguageHandle | null) => void> {
    const existing = this.batches.get(ready);
    if (existing) return existing;
    const batch = new Set<(handle: LanguageHandle | null) => void>();
    this.batches.set(ready, batch);
    const finish = (handle: LanguageHandle | null) => {
      this.batches.delete(ready);
      for (const paint of batch) paint(handle);
      batch.clear();
    };
    void ready.then(finish, () => finish(null));
    return batch;
  }

  dispose(): void {
    for (const batch of this.batches.values()) {
      for (const paint of batch) paint(null);
      batch.clear();
    }
    this.batches.clear();
  }
}

/** The engine and themes are fetched on first use. A view can disappear
 * before the WebAssembly module or the grammar file arrives. */
class Registry {
  private initialization?: Promise<HighlighterCore>;
  private core?: HighlighterCore;
  private disposed = false;

  /** Start loading exactly once, even when multiple languages arrive together. */
  open(): Promise<HighlighterCore> {
    return this.initialization ??= this.initialize();
  }

  /** Do not keep an engine that completed after disposal. */
  private async initialize(): Promise<HighlighterCore> {
    const [core, engine] = await Promise.all([import('shiki/core'), import('shiki/engine/oniguruma')]);
    const instance = await core.createHighlighterCore({
      themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark-default.mjs')],
      langs: [],
      engine: engine.createOnigurumaEngine(import('shiki/wasm')),
    });
    if (this.disposed) {
      instance.dispose();
      throw new Error('The highlighter was disposed during initialization');
    }
    this.core = instance;
    return instance;
  }

  /** Release the tokenizer and its compiled rules. */
  dispose(): void {
    this.disposed = true;
    this.core?.dispose();
    this.core = undefined;
    this.initialization = undefined;
  }
}

let shared: Bundle | undefined;

/** Aliases converge on a single lazy language import in the shared registry. */
class Bundle extends Registry {
  references = 0;
  private readonly ready = new Map<string, Promise<LanguageHandle>>();

  /** The module for a bundled language includes its embedded languages. */
  load(name: string): Promise<LanguageHandle> {
    let ready = this.ready.get(name);
    if (!ready) {
      ready = this.open().then(async core => {
        await core.loadLanguage(builtInGrammars.get(name)!.load);
        return { core, name };
      });
      this.ready.set(name, ready);
    }
    return ready;
  }
}

/** Keep original scopes for theme matching. TextMate keys a compiled grammar by
 * scope, so different definitions of the same scope need distinct registries. */
class HostRegistry extends Registry {
  readonly scopes = new Map<string, TextMateGrammar>();

  /** Reserve all scopes together before the first tokenization can resolve an include. */
  async register(files: readonly TextMateGrammar[]): Promise<LanguageHandle> {
    const registrations: LanguageRegistration[] = [];
    for (const file of files) {
      if (this.scopes.has(file.scopeName)) continue;
      this.scopes.set(file.scopeName, file);
      registrations.push(registration(file));
    }
    const core = await this.open();
    if (registrations.length) core.loadLanguageSync(...registrations);
    return { core, name: 'host:' + files[0].scopeName };
  }
}

/** Loaders and their compiled roots have separate lifetimes in the include graph.
 * A file first read as a dependency can later be selected as a root. */
class HostGrammars {
  private readonly loader: GrammarLoader;
  private readonly ready = new Map<KagamiMD.GrammarSource, Promise<LanguageHandle>>();
  private readonly registries: HostRegistry[] = [];
  private disposed = false;

  constructor(dependencies: ReadonlyMap<string, KagamiMD.GrammarSource>) {
    this.loader = new GrammarLoader(dependencies);
  }

  /** Both consumers use the same in-flight and completed work. */
  load(source: KagamiMD.GrammarSource): Promise<LanguageHandle> {
    let ready = this.ready.get(source);
    if (!ready) {
      ready = this.compile(source);
      this.ready.set(source, ready);
    }
    return ready;
  }

  /** Share a registry wherever every requested scope still means the same thing. */
  private async compile(source: KagamiMD.GrammarSource): Promise<LanguageHandle> {
    const files = await this.loader.load(source);
    if (this.disposed) throw new Error('The grammar owner was disposed');
    let registry = this.registries.find(candidate => files.every(file => {
      const known = candidate.scopes.get(file.scopeName);
      return !known || known === file;
    }));
    if (!registry) {
      registry = new HostRegistry();
      this.registries.push(registry);
    }
    return registry.register(files);
  }

  /** Release all host grammars with this view. */
  dispose(): void {
    this.disposed = true;
    this.loader.dispose();
    for (const registry of this.registries) registry.dispose();
    this.ready.clear();
    this.registries.length = 0;
  }
}

/** Only TextMate fields enter the registry. Its reader clones rule trees before
 * assigning rule IDs, though its declarations describe mutable arrays. */
function registration(file: TextMateGrammar): LanguageRegistration {
  return {
    name: 'host:' + file.scopeName,
    scopeName: file.scopeName,
    patterns: file.patterns,
    repository: file.repository ?? {},
    injections: file.injections,
    injectionSelector: file.injectionSelector,
  } as LanguageRegistration;
}

const themes = { light: 'github-light', dark: 'github-dark-default' };

/** A checkpoint applies only to this grammar and these two themes. */
interface LineGroup {
  readonly from: number;
  readonly to: number;
  readonly state: GrammarState;
  readonly tokens: readonly Highlighter.Token[];
}

/** One mounted body owns at most its last reading. Retain one string and
 * offsets into it so a reused group cannot keep earlier strings alive. */
export class TokenLines {
  private language?: LanguageHandle;
  private text = '';
  private groups: LineGroup[] = [];

  clear(): void {
    this.language = undefined;
    this.text = '';
    this.groups = [];
  }

  /** A change may propagate through arbitrarily many groups. Stop retokenizing
   * only when both the input and the incoming TextMate state agree. */
  read(text: string, language: LanguageHandle): readonly Highlighter.Token[] {
    const old = language === this.language ? this.groups : [];
    const shift = text.length - this.text.length;
    const groups: LineGroup[] = [];
    const result: Highlighter.Token[] = [];
    let index = 0;
    for (let from = 0; from < text.length;) {
      let to = groupEnd(text, from);
      if (!from && to === text.length) {
        this.clear();
        return tokenize(text, language);
      }
      const previous = old[index];
      const state = groups.at(-1)?.state;
      let group: LineGroup | undefined;
      if (previous && sameLines(previous, this.text, text, from)) {
        to = from + previous.to - previous.from;
        if (sameState(state, index ? old[index - 1].state : undefined)) group = moveGroup(previous, from);
        index++;
      } else {
        // A line split shifts the unchanged tail. Try its next boundary within
        // one more group. The next iteration still checks the text and state.
        while (index < old.length && old[index].from + shift < to) index++;
        if (index < old.length) {
          const boundary = old[index].from + shift;
          if (boundary > to && text[boundary - 1] === '\n' && boundary <= groupEnd(text, to)) to = boundary;
        }
      }
      if (!group) {
        const lines = language.core.codeToTokensWithThemes(text.slice(from, to), { lang: language.name, themes, grammarState: state });
        const end = language.core.getLastGrammarState(lines);
        if (!end) {
          this.clear();
          return tokenize(text, language);
        }
        group = { from, to, state: end, tokens: styledTokens(lines, from) };
      }
      groups.push(group);
      for (const token of group.tokens) result.push(token);
      from = to;
    }
    this.language = language;
    this.text = text;
    this.groups = groups;
    return result;
  }
}

/** Only the final group can end partway through a line. */
function sameLines(group: LineGroup, before: string, text: string, from: number): boolean {
  if (group.to === before.length && from + group.to - group.from !== text.length) return false;
  return text.startsWith(before.slice(group.from, group.to), from);
}

/** Split after LF, keeping CRLF and UTF-16 offsets intact. */
function groupEnd(text: string, from: number): number {
  for (let line = 0; line < 32; line++) {
    const end = text.indexOf('\n', from);
    if (end < 0) return text.length;
    from = end + 1;
  }
  return from;
}

/** Reuse identical stacks. At the root the tokenizer may create a fresh
 * equivalent stack. Inside a rule even the line-end capture can matter. */
function sameState(first: GrammarState | undefined, second: GrammarState | undefined): boolean {
  if (first === second) return true;
  if (!first || !second) return false;
  for (const theme of [themes.light, themes.dark]) {
    const left = first.getInternalStack(theme);
    const right = second.getInternalStack(theme);
    if (!left || !right || left !== right && (left.depth !== 1 || !left.equals(right))) return false;
  }
  return true;
}

function moveGroup(group: LineGroup, from: number): LineGroup {
  const offset = from - group.from;
  if (!offset) return group;
  const tokens = group.tokens.map(token => ({ from: token.from + offset, to: token.to + offset, style: token.style }));
  return { from, to: group.to + offset, state: group.state, tokens };
}

function tokenize(text: string, language: LanguageHandle): readonly Highlighter.Token[] {
  return styledTokens(language.core.codeToTokensWithThemes(text, { lang: language.name, themes }), 0);
}

/** Both palettes share token boundaries. Switching themes leaves editable DOM intact. */
function styledTokens(lines: readonly ThemedTokenWithVariants[][], offset: number): Highlighter.Token[] {
  const result: Highlighter.Token[] = [];
  for (const line of lines) {
    for (const token of line) {
      if (!token.content) continue;
      const light = token.variants.light;
      const style = [
        `--editor-shiki-light:${light.color ?? 'inherit'}`,
        `--editor-shiki-dark:${token.variants.dark.color ?? 'inherit'}`,
        'color:var(--editor-shiki-light)',
        'color:light-dark(var(--editor-shiki-light),var(--editor-shiki-dark))',
      ];
      const font = light.fontStyle ?? 0;
      if (font > 0) {
        if (font & 1) style.push('font-style:italic');
        if (font & 2) style.push('font-weight:bold');
        if (font & 4) style.push('text-decoration:underline');
      }
      const from = offset + token.offset;
      result.push({ from, to: from + token.content.length, style: style.join(';') });
    }
  }
  return result;
}
