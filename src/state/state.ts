/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable } from '@llvkagami/lifecycle';
import * as pm from 'prosemirror-history';
import { type Command, EditorState, type Plugin, Selection, TextSelection, type Transaction } from 'prosemirror-state';
import { executeDocumentCommand } from '../editor/commands.js';
import type { KagamiMD } from '../editor/editor.js';
import type { CompiledPlugins } from '../editor/plugin.js';
import { compilePlugins } from '../editor/plugins.js';
import { type EditorLoc, read, Source, type SourceLoc } from '../source/index.js';
import { expression, type Extension, Parser, tag, wikilink } from '../syntax/index.js';
import { schema } from '../types/schema.js';
import { defaultUnparseOptions, type unparse } from '../unparse/unparse.js';
import { editStart } from './changes.js';
import { pendingSyntax } from './correction.js';
import { FormulaIndex } from './formulas.js';
import { finishHistory, historyOrigin } from './history.js';
import { canRunCommand } from './input.js';

/** Renderer errors use the same reporting channel as listener errors. */
function reportRendererError(error: unknown): void {
  if (typeof globalThis.reportError === 'function') globalThis.reportError(error);
  else setTimeout(() => { throw error; }, 0);
}

/**
 * A document: its Markdown text and its history. It needs no editor: a command that needs
 * only the document runs on a state that nothing shows.
 *
 * `new KagamiState` installs only persistent document plugins and fixes the writing options for
 * the document. Attaching a `KagamiMD` reconfigures view-state plugins in, and detaching
 * reconfigures them back out. Destroying the document destroys its attachment.
 */
export class KagamiState extends AbstractDisposable {
  /** @internal */
  readonly parser: Parser;
  /** @internal */
  readonly plugins: CompiledPlugins;
  /** @internal */
  readonly tagEnabled: boolean;
  /** @internal */
  readonly wikilinkEnabled: boolean;
  private rendering = false;
  private readonly formula: KagamiMD.Formula | null;
  private readonly _onDidChangeContent = this._register(new Emitter<KagamiState.ContentChangeEvent>());
  private readonly _onDidChangePending = this._register(new Emitter<boolean>());
  private readonly statePlugins: readonly Plugin[];
  private current: EditorState;
  private editor: KagamiMD | null = null;
  private destroyed = false;
  private destroying = false;

  get onDidChangeContent(): Event<KagamiState.ContentChangeEvent> {
    return this._onDidChangeContent.event;
  }

  /** Fires with the new value when an operation changes whether block syntax is pending. */
  get onDidChangePending(): Event<boolean> {
    return this._onDidChangePending.event;
  }

  constructor(spec: KagamiState.Spec = {}) {
    super();
    this.tagEnabled = spec.tag != null;
    this.wikilinkEnabled = spec.wikilink != null;
    const extensions: Extension[] = [];
    if (this.wikilinkEnabled) extensions.push(wikilink);
    if (this.tagEnabled) extensions.push(tag);
    const host = spec.formula;
    this.formula = host ? {
      grammar: host.grammar,
      change: host.change ? splices => this.render(() => host.change!(splices)) : undefined,
      mount: (value, target) => {
        const handle = this.render(() => host.mount(value, target));
        if (handle) return { dispose: () => this.render(() => handle.dispose()) };
      },
    } : null;
    if (this.formula) extensions.push(expression);
    this.parser = new Parser({
      target: 'editor',
      cjkFriendly: spec.cjkFriendly !== false,
      extensions,
      frontmatterReferences: spec.frontmatter?.references ?? false,
    });
    this.plugins = compilePlugins({ ...spec, formula: this.formula });
    const options: unparse.Options = {
      parser: this.parser,
      keepEmptyParagraph: spec.keepEmptyParagraph ?? defaultUnparseOptions.keepEmptyParagraph,
      keepEmptySetextHeading: spec.keepEmptySetextHeading ?? defaultUnparseOptions.keepEmptySetextHeading,
      keepStartingSpaceOrTab: spec.keepStartingSpaceOrTab ?? defaultUnparseOptions.keepStartingSpaceOrTab,
    };
    const initial = read(spec.markdown ?? '', options);
    this.statePlugins = this.plugins.state(this);
    this.current = EditorState.create({
      schema,
      ...initial,
      selection: Selection.atStart(initial.doc),
      plugins: this.statePlugins,
    });
    if (this.formula?.change) {
      const splices = FormulaIndex.get(this.current).initial();
      this.formula.change(splices);
    }
  }

  /** Keep the settled state and its presentations together until the host returns.
   * Report a failing callback like a failing event listener, then finish publication. */
  private render<T>(run: () => T): T | undefined {
    this.rendering = true;
    try {
      return run();
    } catch (error) {
      reportRendererError(error);
      return undefined;
    } finally {
      this.rendering = false;
    }
  }

  /** Decline a nested write without throwing through a partially mounted handle.
   * @internal */
  canChange(): boolean {
    if (!this.rendering) return true;
    reportRendererError(new RangeError('Cannot change this editor from a formula callback'));
    return false;
  }

  getMarkdown(): string {
    this.assertAlive();
    return Source.get(this.current).text();
  }

  /** Whether block syntax is waiting for conversion. The current Markdown can reopen with a different structure. */
  isPending(): boolean {
    this.assertAlive();
    return pendingSyntax(this.current);
  }

  sourceToEditor(location: SourceLoc, assoc: -1 | 1 = 1): EditorLoc {
    this.assertAlive();
    return Source.get(this.current).sourceToEditor(location, assoc);
  }

  editorToSource(location: EditorLoc, assoc: -1 | 1 = 1): SourceLoc {
    this.assertAlive();
    return Source.get(this.current).editorToSource(location, assoc);
  }

  /** Where the selection starts and where its moving end is. They are equal for a cursor. */
  getSelection(): KagamiState.Selection {
    this.assertAlive();
    const { anchor, head } = this.current.selection;
    return { anchor: anchor as EditorLoc, head: head as EditorLoc };
  }

  /** Select from `anchor` to `head`, or put the cursor at `anchor`, at the nearest text. */
  setSelection(anchor: EditorLoc, head: EditorLoc = anchor): void {
    this.assertAlive();
    if (!this.canChange()) return;
    const { doc } = this.current;
    this.applyTransaction(this.current.tr.setSelection(TextSelection.between(doc.resolve(anchor), doc.resolve(head))));
  }

  /** Execute a pure-JSON document command on this state. */
  execute(command: KagamiState.Command): boolean {
    this.assertAlive();
    return this.canChange() && executeDocumentCommand(this, command);
  }

  /** Take back the last change. Returns `false` when there is none. */
  undo(): boolean {
    return this.runCommand(pm.undo);
  }

  /** Apply again the last undone change. Returns `false` when there is none. */
  redo(): boolean {
    return this.runCommand(pm.redo);
  }

  /** @internal */
  get editorState(): EditorState { return this.current; }

  /**
   * Apply against the current immutable state. A retained asynchronous intent must create a
   * new transaction; document equality alone cannot validate its selection or plugin state.
   * All appended transactions settle before the attached view publishes the result.
   * @internal
   */
  applyTransaction(transaction: Transaction, baseState: EditorState = this.current): EditorState {
    this.assertAlive();
    if (!this.canChange()) return this.current;
    if (baseState !== this.current) {
      throw new RangeError('A transaction must be dispatched against the current editor state');
    }
    const applied = baseState.applyTransaction(transaction.setMeta(editStart, baseState));
    const edit = Source.get(applied.state).changes;
    const next = finishHistory(Source.settle(applied.state, edit, baseState), applied.transactions);
    if (next === baseState) return next;
    this.current = next;
    if (this.formula?.change && edit) {
      const splices = FormulaIndex.get(next).changes(baseState, next, edit.ranges);
      if (splices.length) this.formula.change(splices);
    }
    const editor = this.editor;
    if (editor?.view && !editor.isDisposed()) {
      editor.view.updateState(next);
    }
    if (next.doc !== baseState.doc && this._onDidChangePending.hasListeners()) {
      const pending = pendingSyntax(next);
      if (pending !== pendingSyntax(baseState)) this._onDidChangePending.fire(pending);
    }
    if (!Source.get(next).sameText(Source.get(baseState))) {
      this._onDidChangeContent.fire(historyOrigin(applied.transactions, baseState, next));
    }
    return next;
  }

  /** @internal */
  runCommand(command: Command): boolean {
    this.assertAlive();
    const state = this.current;
    const view = this.editor?.view;
    return this.canChange() && canRunCommand(state, view) && command(state, transaction => this.applyTransaction(transaction, state), view);
  }

  /** Reject a second view before the constructor creates any resources. @internal */
  assertAttachable(): void {
    this.assertAlive();
    if (this.rendering) throw new RangeError('Cannot attach a view during a formula callback');
    if (this.editor) throw new Error('State is already attached to an editor');
  }

  /** Attach the editor view and reconfigure view-state plugins onto the document state. @internal */
  attachView(editor: KagamiMD): void {
    this.editor = editor;
    this.current = this.current.reconfigure({
      plugins: [...this.statePlugins, ...this.plugins.viewState(editor)],
    });
  }

  /** Detach the editor view and reconfigure back to persistent document plugins. @internal */
  detachView(editor: KagamiMD): void {
    if (this.editor !== editor) return;
    this.editor = null;
    if (!this.destroyed && !this.destroying) {
      this.current = this.current.reconfigure({ plugins: this.statePlugins });
    }
  }

  isDisposed(): boolean { return this.destroyed; }

  override dispose(): void {
    if (this.destroyed || this.destroying) return;
    if (!this.canChange()) return;
    this.destroying = true;
    try {
      this.editor?.dispose();
    } finally {
      this.editor = null;
      this.destroyed = true;
      this.destroying = false;
      super.dispose();
    }
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error('Editor state is disposed');
  }
}

export namespace KagamiState {
  /** Pure-JSON document commands accepted by {@link KagamiState.execute}. */
  export type Command = KagamiMD.DocumentCommand;

  /** Fired by {@link KagamiState.onDidChangeContent} when the settled Markdown text changes. */
  export interface ContentChangeEvent {
    readonly isUndoing: boolean;
    readonly isRedoing: boolean;
  }

  /** A text selection range inside a document state. */
  export interface Selection {
    readonly anchor: EditorLoc;
    readonly head: EditorLoc;
  }

  /** How the document reads structured front matter. */
  export interface FrontmatterOptions {
    /** Recognize enabled tags and wiki links that occupy a whole YAML string value. Defaults to false. */
    readonly references?: boolean;
  }

  /** The initial Markdown and the writing options fixed for the document's lifetime. */
  export interface Spec extends Partial<unparse.Preferences> {
    /** The Markdown text to begin with. */
    readonly markdown?: string;
    /** Use CJK-friendly inline delimiter boundaries. Defaults to true. */
    readonly cjkFriendly?: boolean;
    /** Enable `#tag` syntax when an object is given; `null` or omission disables it. */
    readonly tag?: Record<string, never> | null;
    /** Enable `[[wikilink]]` syntax when an object is given; `null` or omission disables it. */
    readonly wikilink?: Record<string, never> | null;
    /** Supply a local provider to enable brace-delimited formulas. Disabled by default. */
    readonly formula?: KagamiMD.Formula | null;
    readonly frontmatter?: FrontmatterOptions;
  }
}
