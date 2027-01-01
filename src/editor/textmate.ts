/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { KagamiMD } from './editor.js';

/** A TextMate grammar as written in a .tmLanguage.json file. */
export interface TextMateGrammar {
  readonly scopeName: string;
  readonly name?: string;
  readonly fileTypes?: readonly string[];
  readonly firstLineMatch?: string;
  readonly patterns: readonly TextMateGrammar.Rule[];
  readonly repository?: TextMateGrammar.Repository;
  readonly injections?: TextMateGrammar.Repository;
  readonly injectionSelector?: string;
}

export namespace TextMateGrammar {
  export type Repository = Readonly<Record<string, Rule>>;
  export type Captures = Readonly<Record<string, Rule>>;

  /** The field names and regex strings are those of a .tmLanguage.json file. */
  export interface Rule {
    readonly name?: string;
    readonly contentName?: string;
    readonly include?: string;
    readonly match?: string;
    readonly captures?: Captures;
    readonly begin?: string;
    readonly beginCaptures?: Captures;
    readonly end?: string;
    readonly endCaptures?: Captures;
    readonly while?: string;
    readonly whileCaptures?: Captures;
    readonly applyEndPatternLast?: boolean;
    readonly patterns?: readonly Rule[];
    readonly repository?: Repository;
  }
}

/** Read a host's grammar files once per view. The dependency walk belongs to a
 * single root so that two hosts of the same scope never supply each other's rules.
 * @internal */
export class GrammarLoader {
  private readonly files = new Map<KagamiMD.GrammarSource, PromiseWithResolvers<TextMateGrammar>>();
  private disposed = false;

  constructor(readonly dependencies: ReadonlyMap<string, KagamiMD.GrammarSource>) {}

  /** Resolve an entire include graph before the first tokenization. */
  async load(source: KagamiMD.GrammarSource): Promise<readonly TextMateGrammar[]> {
    const root = await this.read(source);
    const graph = new Includes(this, root);
    await graph.visit(root.scopeName);
    return Array.from(graph.grammars.values());
  }

  /** Wait on a promise owned by the view. The host can keep its own promise
   * pending for another editor. A failed load stays settled across edits. */
  read(source: KagamiMD.GrammarSource): Promise<TextMateGrammar> {
    if (this.disposed) throw new Error('The grammar loader has been disposed');
    if (typeof source !== 'function') return Promise.resolve(source);
    let file = this.files.get(source);
    if (!file) {
      file = Promise.withResolvers<TextMateGrammar>();
      this.files.set(source, file);
      void Promise.resolve().then(source).then(file.resolve, file.reject);
    }
    return file.promise;
  }

  /** Release waiting callbacks even if the host never finishes loading. */
  dispose(): void {
    this.disposed = true;
    for (const file of this.files.values()) file.reject(new Error('The grammar loader has been disposed'));
    this.files.clear();
  }
}

/** A TextMate include can select just one repository entry in a different grammar.
 * Follow only reachable rules, including those inside captures and injections. */
class Includes {
  readonly grammars = new Map<string, TextMateGrammar>();
  private readonly visited = new Set<string>();

  constructor(private readonly loader: GrammarLoader, root: TextMateGrammar) {
    this.grammars.set(root.scopeName, root);
  }

  /** Claim the reference before awaiting the file. A cycle closes without
   * making either loader wait for the other one's dependencies. */
  async visit(reference: string): Promise<void> {
    if (this.visited.has(reference)) return;
    this.visited.add(reference);
    const hash = reference.indexOf('#');
    const scope = hash < 0 ? reference : reference.slice(0, hash);
    let grammar = this.grammars.get(scope);
    if (!grammar) {
      const source = this.loader.dependencies.get(scope);
      if (!source) throw new RangeError('Missing TextMate grammar for ' + scope);
      grammar = await this.loader.read(source);
      if (grammar.scopeName !== scope) throw new RangeError('Expected TextMate scope ' + scope);
      this.grammars.set(scope, grammar);
    }
    const rules = new Rules(grammar.scopeName);
    const repository = new RuleScope(grammar.repository ?? {});
    if (hash < 0) {
      rules.read(grammar.patterns, repository);
      if (grammar.injections) rules.read(Object.values(grammar.injections), repository);
    } else {
      const entry = repository.take(reference.slice(hash + 1));
      if (entry) rules.read([entry], repository);
    }
    await Promise.all(Array.from(rules.references, name => this.visit(name)));
  }
}

/** The same object can occur in different local repositories. A named
 * definition belongs to the repository that declared it, even when many
 * nested rules inherit it or it includes itself. */
class RuleScope {
  private readonly visited = new Set<string>();

  constructor(private readonly entries: TextMateGrammar.Repository, private readonly parent?: RuleScope) {}

  /** Claim the nearest definition before following its includes. */
  take(name: string): TextMateGrammar.Rule | undefined {
    if (!Object.hasOwn(this.entries, name)) return this.parent?.take(name);
    if (this.visited.has(name)) return;
    this.visited.add(name);
    return this.entries[name];
  }
}

/** Collect external includes reachable from one grammar or repository entry. */
class Rules {
  readonly references = new Set<string>();

  constructor(private readonly scope: string) {}

  /** Read anonymous patterns at their use site, as a grammar file would. */
  read(patterns: readonly TextMateGrammar.Rule[], repository: RuleScope): void {
    for (const rule of patterns) {
      const local = rule.repository ? new RuleScope(rule.repository, repository) : repository;
      const children = rule.patterns;
      if (children) this.read(children, local);
      for (const captures of [rule.captures, rule.beginCaptures, rule.endCaptures, rule.whileCaptures]) {
        if (captures) this.read(Object.values(captures), local);
      }
      const name = rule.include;
      if (!name || name === '$base') continue;
      if (name.startsWith('#')) {
        const entry = local.take(name.slice(1));
        if (entry) this.read([entry], local);
      } else {
        this.references.add(name === '$self' ? this.scope : name);
      }
    }
  }
}
