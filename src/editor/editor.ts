/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event, Relay } from '@llvkagami/event';
import { AbstractDisposable, type IDisposable } from '@llvkagami/lifecycle';
import { EditorView } from 'prosemirror-view';
import { calloutTypeChoices } from '../schema/callout.js';
import { readImageDestinations, refreshImages } from '../schema/image.js';
import type { EditorLoc } from '../source/index.js';
import { compositionState } from '../state/input.js';
import { KagamiState } from '../state/state.js';
import { prepareClipboard } from './clipboard.js';
import { executeEditorCommand, selectTableAxis } from './commands.js';
import { connectionEvent, createEditorElement } from './dom.js';
import { codeBlockLanguages, CodeLanguages, Highlighter } from './highlight.js';
import { prepareInput } from './input.js';
import { ReferenceController } from './reference.js';
import type { TextMateGrammar } from './textmate.js';
import { TriggerController } from './trigger.js';
import { WidgetController } from './widget.js';

/** Normalize any thrown value into a pure-JSON `KagamiMD.ErrorEvent`. */
function normalizeError(error: unknown): KagamiMD.ErrorEvent {
  if (error instanceof Error) {
    const result: { message: string; name?: string; stack?: string; } = {
      message: error.message,
    };
    if (error.name) result.name = error.name;
    if (error.stack) result.stack = error.stack;
    return Object.freeze(result);
  }
  return Object.freeze({ message: String(error) });
}

/** A rendered document. Its state can outlive this attachment. */
export class KagamiMD extends AbstractDisposable {
  /** Frozen pure-JSON catalog of built-in code block language choices. */
  static readonly codeBlockLanguages: readonly KagamiMD.CodeBlockLanguageChoice[] = codeBlockLanguages;

  /** Frozen pure-JSON catalog of built-in callout declaration choices. */
  static readonly calloutTypes: readonly KagamiMD.CalloutTypeChoice[] = calloutTypeChoices;

  readonly dom: HTMLElement;
  readonly state: KagamiMD.State;
  /** @internal */
  view: EditorView | undefined;
  private readonly _onDidChangeContent = this._register(new Emitter<KagamiMD.ContentChangeEvent>());
  private readonly _onDidChangePending = this._register(new Relay<boolean>());
  /** @internal */
  readonly _onDidError = this._register(new Emitter<KagamiMD.ErrorEvent>());
  /** @internal */
  readonly _onDidChangeTrigger = this._register(new Emitter<KagamiMD.Trigger | null>());
  /** @internal */
  readonly _onDidClickControl = this._register(new Emitter<KagamiMD.ControlClickEvent>());
  /** @internal */
  readonly _onDidChangeAnchor = this._register(new Emitter<KagamiMD.AnchorChangeEvent>());
  /** @internal */
  readonly _onDidInterceptKey = this._register(new Emitter<KagamiMD.InterceptedKeyEvent>());
  /** @internal */
  readonly _onDidChangeFocus = this._register(new Emitter<KagamiMD.FocusChangeEvent>());
  /** @internal */
  readonly _onDidChangeImageDestinations = this._register(new Emitter<readonly string[]>());
  /** @internal */
  readonly drawnSelection: boolean;
  /** @internal */
  readonly concealQuotePrefix: boolean;
  /** @internal */
  readonly codeLanguages: CodeLanguages;
  /** @internal */
  readonly highlighter: Highlighter;
  /** @internal */
  readonly references: ReferenceController;
  /** @internal */
  readonly widgets: WidgetController;
  /** @internal */
  readonly triggers: TriggerController;
  private readonly imageURLs = new Map<string, string>();
  private readonly ownsState: boolean;
  private readonly detachHandlers = new Set<() => void>();
  private readOnlyValue: boolean;
  private destroyed = false;
  private destroying = false;

  /** Fires after the document's Markdown changes. */
  get onDidChangeContent(): Event<KagamiMD.ContentChangeEvent> { return this._onDidChangeContent.event; }
  /** Fires with the new value when block syntax starts or stops being pending. */
  get onDidChangePending(): Event<boolean> { return this._onDidChangePending.event; }
  /** Reports errors raised by editor operations. */
  get onDidError(): Event<KagamiMD.ErrorEvent> { return this._onDidError.event; }
  /** Fires when the live trigger, its text, or its viewport rectangle changes. */
  get onDidChangeTrigger(): Event<KagamiMD.Trigger | null> { return this._onDidChangeTrigger.event; }
  /** Fires when the user clicks or keyboard-activates a document control. */
  get onDidClickControl(): Event<KagamiMD.ControlClickEvent> { return this._onDidClickControl.event; }
  /** Reports a moved control anchor, or a null rectangle when its owner is lost. */
  get onDidChangeAnchor(): Event<KagamiMD.AnchorChangeEvent> { return this._onDidChangeAnchor.event; }
  /** Fires for chords intercepted by the current widget's borrowed keys. */
  get onDidInterceptKey(): Event<KagamiMD.InterceptedKeyEvent> { return this._onDidInterceptKey.event; }
  /** Reports focus entering or leaving the editor. */
  get onDidChangeFocus(): Event<KagamiMD.FocusChangeEvent> { return this._onDidChangeFocus.event; }
  /** Fires when the user clicks an enabled link, wikilink, or tag reference. */
  get onDidClickReference(): Event<KagamiMD.ReferenceClickEvent> { return this.references.onDidClick; }
  /** Reports the authored image destinations when their set changes. */
  get onDidChangeImageDestinations(): Event<readonly string[]> { return this._onDidChangeImageDestinations.event; }

  /** Create an editor together with an owned {@link KagamiState}, mounting into `parent` when non-null. */
  constructor(parent?: Element | DocumentFragment | null, spec?: KagamiMD.Spec);
  /** Attach an editor to an existing {@link KagamiState} without taking ownership, mounting into `parent` when non-null. */
  constructor(parent: Element | DocumentFragment | null, state: KagamiState, spec?: KagamiMD.View.Spec);
  constructor(
    parent: Element | DocumentFragment | null = null,
    stateOrSpec: KagamiState | KagamiMD.Spec = {},
    maybeViewSpec?: KagamiMD.View.Spec,
  ) {
    super();
    let state: KagamiState;
    let spec: KagamiMD.View.Spec;
    let ownsState: boolean;
    if (stateOrSpec instanceof KagamiState) {
      state = stateOrSpec;
      spec = maybeViewSpec ?? {};
      ownsState = false;
    } else {
      state = new KagamiState({
        ...stateOrSpec,
        tag: stateOrSpec.tag ? {} : null,
        wikilink: stateOrSpec.wikilink ? {} : null,
        frontmatter: { references: stateOrSpec.frontmatter?.references ?? false },
      });
      spec = {
        ...stateOrSpec,
        tag: stateOrSpec.tag ?? undefined,
        wikilink: stateOrSpec.wikilink ?? undefined,
        frontmatter: { concealQuotePrefix: stateOrSpec.frontmatter?.concealQuotePrefix ?? false },
      };
      ownsState = true;
    }
    this.state = state;
    this.drawnSelection = spec.drawnSelection ?? false;
    this.concealQuotePrefix = spec.frontmatter?.concealQuotePrefix ?? false;
    this.ownsState = ownsState;
    this.state.assertAttachable();
    this.readOnlyValue = spec.readOnly ?? false;
    try {
      this.codeLanguages = spec.codeBlockLanguages?.length || spec.grammarDependencies
        ? new CodeLanguages(spec) : CodeLanguages.builtIn;
      this.highlighter = this._register(Highlighter.acquire(this.codeLanguages));
      this.dom = createEditorElement(document);
      this.references = new ReferenceController(this, spec);
      this.widgets = new WidgetController(this);
      this.triggers = new TriggerController(this);
      this.references.syncCursorAttributes();
      const content = this.dom.appendChild(document.createElement('div'));
      this.state.attachView(this);
      this._register(this.state.onDidChangeContent(event => this._onDidChangeContent.fire(event)));
      this._onDidChangePending.input = this.state.onDidChangePending;
      const editor = this;
      const view = new EditorView(
        { mount: content },
        {
          state: this.state.editorState,
          plugins: this.state.plugins.view(this),
          editable: () => !this.readOnlyValue,
          dispatchTransaction(transaction) {
            if (editor.destroyed) return;
            try {
              prepareClipboard(this.state, transaction);
              prepareInput(this.state, transaction);
              editor.state.applyTransaction(transaction, this.state);
            } catch (error) {
              editor.reportError(error);
            }
          },
        },
      );
      if (this.destroyed) {
        view.destroy();
        throw new Error('Editor was disposed during construction');
      }
      this.view = view;
      if (view.state !== this.state.editorState) view.updateState(this.state.editorState);
      this.dom.addEventListener(connectionEvent, this.connectionChanged);
      parent?.appendChild(this.dom);
    } catch (error) {
      try {
        this.dispose();
      } catch { /* Preserve the construction error. */ }
      throw error;
    }
  }

  /** The current Markdown text of the document. */
  getMarkdown(): string {
    this.assertAlive();
    return this.state.getMarkdown();
  }

  /** Frozen picker choices for this view, including host languages. */
  getCodeBlockLanguages(): readonly KagamiMD.CodeBlockLanguageChoice[] {
    this.assertAlive();
    return this.codeLanguages.choices;
  }

  /** Whether block syntax is waiting for conversion. See {@link KagamiState.isPending}. */
  isPending(): boolean {
    this.assertAlive();
    return this.state.isPending();
  }

  /** Whether edits on this editor view are currently disabled. */
  isReadOnly(): boolean { return this.readOnlyValue; }

  /** Disable or enable editing. Entering read-only mode retires the current widget and trigger. */
  setReadOnly(value: boolean): void {
    this.assertAlive();
    if (!this.state.canChange()) return;
    const changed = value !== this.readOnlyValue;
    this.readOnlyValue = value;
    if (value) {
      this.widgets.onReadOnlyChanged(true);
      this.triggers.retire();
    }
    if (!changed) return;
    this.view?.setProps({ editable: () => !this.readOnlyValue });
    this.references.syncCursorAttributes();
  }

  /** Whether the editor view currently holds focus. */
  hasFocus(): boolean { return !this.destroyed && !!this.view?.hasFocus(); }

  /** Give keyboard focus to the editor view. */
  focus(): void {
    this.assertAlive();
    if (!this.state.canChange()) return;
    this.view?.focus();
  }

  /** Execute a pure-JSON command on this editor. */
  execute(command: KagamiMD.Command): boolean {
    this.assertAlive();
    return this.state.canChange() && executeEditorCommand(this, command);
  }

  /** Take back the last change. Returns `false` when there is none. */
  undo(): boolean {
    this.assertAlive();
    return this.state.undo();
  }

  /** Apply again the last undone change. Returns `false` when there is none. */
  redo(): boolean {
    this.assertAlive();
    return this.state.redo();
  }

  /** Copy the active selection, or the addressed table row or column, through the browser clipboard. */
  copy(target?: KagamiMD.TableAxisTarget): boolean {
    this.assertAlive();
    return this.clipboard('copy', target);
  }

  /** Cut the active selection, or the addressed table row or column, through the browser clipboard. */
  cut(target?: KagamiMD.TableAxisTarget): boolean {
    this.assertAlive();
    return this.clipboard('cut', target);
  }

  /** The inline syntax trigger currently active at the caret, or `null` when none is active. */
  getTrigger(): KagamiMD.Trigger | null {
    if (this.destroyed) return null;
    return this.triggers.getTrigger();
  }

  /** The effective state of the live control or trigger widget, or `null`. */
  getWidgetState(): KagamiMD.WidgetState | null {
    if (this.destroyed) return null;
    return this.widgets.getWidgetState();
  }

  /** Bind the host widget to one live owner, or release it with `null`. */
  setWidgetState(state: KagamiMD.WidgetState | null): void {
    this.assertAlive();
    if (!this.state.canChange()) return;
    this.widgets.setWidgetState(state);
  }

  /** The sorted deduplicated list of authored image destinations currently referenced in the document. */
  getImageDestinations(): readonly string[] {
    this.assertAlive();
    return readImageDestinations(this);
  }

  /** Merge resolved image URLs (`null` resets a destination back to its authored value) and refresh images. */
  setImageURLs(urls: Readonly<Record<string, string | null>>): void {
    this.assertAlive();
    if (!this.state.canChange()) return;
    let changed = false;
    for (const [destination, resolved] of Object.entries(urls)) {
      if (resolved === null) {
        if (this.imageURLs.delete(destination)) changed = true;
      } else if (this.imageURLs.get(destination) !== resolved) {
        this.imageURLs.set(destination, resolved);
        changed = true;
      }
    }
    if (changed) refreshImages(this);
  }

  /** @internal */
  resolveImageURL(destination: string): string {
    return this.imageURLs.get(destination) ?? destination;
  }

  /** Run a browser clipboard operation for a selection or table axis that permits it. */
  private clipboard(operation: 'copy' | 'cut', target?: KagamiMD.TableAxisTarget): boolean {
    // Both operations focus the view and can change a table selection.
    if (!this.state.canChange()) return false;
    const view = this.view;
    if (!view || view.composing || compositionState(view.state)?.isComposing) return false;
    if (operation === 'cut' && (!view.editable || this.readOnlyValue)) return false;
    if (target !== undefined ? !selectTableAxis(this, target) : view.state.selection.empty) return false;
    if (this.destroyed || view.isDestroyed) return false;
    view.focus();
    return view.dom.ownerDocument.execCommand(operation);
  }

  /** Register settlement that must finish before the native view is destroyed. @internal */
  beforeDetach(action: () => void): () => void {
    this.detachHandlers.add(action);
    return () => { this.detachHandlers.delete(action); };
  }

  /** Whether this attachment has been disposed. */
  isDisposed(): boolean { return this.destroyed; }

  /** Settle pending input, release the view, and dispose or detach its document state. */
  override dispose(): void {
    if (this.destroyed || this.destroying) return;
    if (!this.state.canChange()) return;
    this.destroying = true;
    const errors: unknown[] = [];
    const clean = (action: () => void) => {
      try {
        action();
      } catch (error) {
        errors.push(error);
      }
    };
    const view = this.view;
    for (const detach of this.detachHandlers) clean(detach);
    this.detachHandlers.clear();
    this.dom?.removeEventListener(connectionEvent, this.connectionChanged);
    clean(() => this.widgets?.destroy());
    clean(() => this.references?.destroy());
    // Presentation handles can still read the document while the view releases them.
    clean(() => view?.destroy());
    this.destroyed = true;
    this.imageURLs.clear();
    this.dom?.remove();
    if (this.ownsState) clean(() => this.state.dispose());
    else clean(() => this.state.detachView(this));
    clean(() => super.dispose());
    this.view = undefined;
    this.destroying = false;
    if (errors.length) throw errors[0];
  }

  /** @internal */
  reportError(error: unknown): void {
    if (this.destroyed) return;
    if (this._onDidError.hasListeners()) this._onDidError.fire(normalizeError(error));
    else throw error;
  }

  /** Refresh the view's root on adoption and retire sessions when detached. */
  private connectionChanged = (): void => {
    const view = this.view;
    if (this.destroyed || !view) return;
    view.updateRoot();
    if (!this.dom.isConnected) this.triggers.retire();
    view.setProps({});
  };

  /** Reject operations that require a mounted attachment after teardown. */
  private assertAlive(): void {
    if (this.destroyed) throw new Error('Editor is disposed');
  }
}

export namespace KagamiMD {
  /** A TextMate grammar or a loader shared by code blocks and formulas. */
  export type GrammarSource = TextMateGrammar | (() => Promise<TextMateGrammar>);

  /** A local dependency supplied at construction. During change, mount and disposal,
   * read the document and update results freely. Schedule edits after the callback
   * returns. Synchronous writes are refused and reported through global
   * reportError. Boolean commands return false. Attaching a view throws. */
  export interface Formula {
    /** Colors the source independently of the rendered result. */
    readonly grammar?: GrammarSource;
    /** Receive the initial insertion, then only settled edits, before their new targets mount. */
    change?(splices: readonly Formula.Splice[]): void;
    /** The target lives in an open shadow root. Supply local styles there.
     * Its optional handle is disposed when the presentation ends. */
    mount(occurrence: Formula.Occurrence, target: HTMLElement): IDisposable | void;
  }

  export namespace Formula {
    /** One revision of a formula. Its ID is local to the document and can survive edits. */
    export interface Occurrence {
      readonly id: number;
      readonly type: 'inline' | 'block';
      /** Literal input without the delimiting braces. */
      readonly source: string;
    }

    /** Replace a run in the host's sequence. Apply a batch in the order supplied. */
    export interface Splice {
      readonly index: number;
      readonly deleteCount: number;
      readonly insert: readonly Occurrence[];
    }
  }

  /** Primitive JSON values permitted across the FFI boundary. */
  export type JSONPrimitive = string | number | boolean | null;

  /** Pure JSON data permitted across the FFI boundary. */
  export type JSONValue =
    | JSONPrimitive
    | readonly JSONValue[]
    | { readonly [key: string]: JSONValue; };

  /** Pure-JSON viewport rectangle. */
  export interface Rect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }

  /** Pure-JSON range in editor coordinates. */
  export interface EditorRange {
    readonly from: EditorLoc;
    readonly to: EditorLoc;
  }

  /** Pure-JSON error payload emitted by {@link KagamiMD.onDidError}. */
  export interface ErrorEvent {
    readonly message: string;
    readonly name?: string;
    readonly stack?: string;
  }

  /** How primary clicks activate links, tags, or wikilinks on an editor view. */
  export type ClickMode = 'none' | 'click' | 'mod-click';

  /** View options accepted when attaching an existing {@link KagamiState}. Every field may be left out. */
  export namespace View {
    /** How the view presents structured front matter. */
    export interface FrontmatterOptions {
      /** Hide the first literal apostrophe outside the YAML value being edited. Defaults to false. */
      readonly concealQuotePrefix?: boolean;
    }

    /** Options for rendering and integrating an editor view without document state. */
    export interface Spec {
      /** Additional languages in registration order. The last use of each name or alias wins. */
      readonly codeBlockLanguages?: readonly CodeBlockLanguage[];
      /** Grammars referenced by other grammars, keyed by their exact TextMate scope names. */
      readonly grammarDependencies?: Readonly<Record<string, GrammarSource>>;
      readonly readOnly?: boolean;
      /** Draw text selection highlights instead of native highlights. Defaults to false. */
      readonly drawnSelection?: boolean;
      readonly link?: { readonly click?: ClickMode; };
      readonly tag?: { readonly click?: ClickMode; };
      readonly wikilink?: { readonly click?: ClickMode; };
      readonly frontmatter?: FrontmatterOptions;
    }
  }

  /** Options accepted by `new KagamiMD(parent, spec)` when creating a standalone editor. Every field may be left out. */
  export interface Spec extends Omit<State.Spec, 'tag' | 'wikilink' | 'frontmatter'>, Omit<View.Spec, 'tag' | 'wikilink' | 'frontmatter'> {
    /** Enable `#tag` syntax when an object is given; `null` or omission disables it. */
    readonly tag?: { readonly click?: ClickMode; } | null;
    /** Enable `[[wikilink]]` syntax when an object is given; `null` or omission disables it. */
    readonly wikilink?: { readonly click?: ClickMode; } | null;
    readonly frontmatter?: State.FrontmatterOptions & View.FrontmatterOptions;
  }

  /** The document owner, defined once in the state subsystem. */
  export import State = KagamiState;

  /** Fired by {@link KagamiMD.onDidChangeContent} when the settled Markdown text changes. */
  export type ContentChangeEvent = State.ContentChangeEvent;

  /** One expanded block control or one live inline trigger coordinated by the host. */
  export type WidgetState =
    | {
      readonly type: 'control';
      readonly controlId: number;
      readonly controlsId?: string;
      readonly keys?: readonly string[];
    }
    | {
      readonly type: 'trigger';
      readonly triggerId: number;
      readonly keys?: readonly string[];
    };

  /** Active inline syntax trigger at the caret, discriminated by `type`. */
  export type Trigger =
    | {
      readonly type: 'tag';
      readonly id: number;
      readonly range: EditorRange;
      readonly query: string;
      readonly rect: Rect;
    }
    | {
      readonly type: 'wikilink';
      readonly id: number;
      readonly range: EditorRange;
      readonly embed: boolean;
      readonly query: string;
      readonly alias: string | null;
      readonly rect: Rect;
    }
    | {
      readonly type: 'callout';
      readonly id: number;
      readonly range: EditorRange;
      readonly query: string;
      readonly rect: Rect;
    };

  /** A grammar and the spellings by which a code fence can select it. */
  export interface CodeBlockLanguage extends CodeBlockLanguageChoice {
    readonly aliases?: readonly string[];
    readonly grammar: GrammarSource;
  }

  /** A language offered by the picker. Only these fields cross a native bridge. */
  export interface CodeBlockLanguageChoice {
    readonly value: string;
    readonly label: string;
  }

  /** A supported callout declaration type. */
  export type CalloutType = 'note' | 'tip' | 'important' | 'warning' | 'caution';

  /** One declaration type and its display label offered by {@link KagamiMD.calloutTypes}. */
  export interface CalloutTypeChoice {
    readonly value: CalloutType;
    readonly label: string;
  }

  /** A structured frontmatter value type. */
  export type FrontmatterValueType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

  /** A scalar value or a collection with its current YAML layout. */
  export type FrontmatterEntryValue =
    | {
      readonly type: 'string' | 'number' | 'boolean' | 'null';
    }
    | {
      readonly type: 'array' | 'object';
      readonly layout: 'flow' | 'block' | 'empty-flow';
    };

  /** A GFM column alignment, or `'default'` when the delimiter cell sets none. */
  export type TableAlign = 'default' | 'left' | 'center' | 'right';

  /** Pure-JSON event emitted when an in-canvas block control is clicked. */
  export type ControlClickEvent =
    | {
      readonly type: 'code-block-language';
      readonly controlId: number;
      readonly pos: EditorLoc;
      readonly rect: Rect;
      readonly language: string;
    }
    | {
      readonly type: 'callout-type';
      readonly controlId: number;
      readonly pos: EditorLoc;
      readonly rect: Rect;
      readonly calloutType: CalloutType;
    }
    | {
      readonly type: 'frontmatter-entry';
      readonly controlId: number;
      readonly pos: EditorLoc;
      readonly rect: Rect;
      readonly entryType: 'property' | 'item';
      readonly value: FrontmatterEntryValue;
      readonly convertibleTo: readonly FrontmatterValueType[];
    }
    | {
      readonly type: 'table-row';
      readonly controlId: number;
      readonly pos: EditorLoc;
      readonly rect: Rect;
      readonly index: number;
      readonly count: number;
    }
    | {
      readonly type: 'table-column';
      readonly controlId: number;
      readonly pos: EditorLoc;
      readonly rect: Rect;
      readonly index: number;
      readonly count: number;
      readonly align: TableAlign;
    };

  /** Geometry update or detachment notification for the currently expanded control anchor. */
  export interface AnchorChangeEvent {
    readonly controlId: number;
    readonly rect: Rect | null;
  }

  /** Pure-JSON keystroke intercepted under the active widget's borrowed keys. */
  export type InterceptedKeyEvent =
    | {
      readonly type: 'control';
      readonly controlId: number;
      readonly key: string;
      readonly code: string;
      readonly shiftKey: boolean;
      readonly ctrlKey: boolean;
      readonly altKey: boolean;
      readonly metaKey: boolean;
      readonly repeat: boolean;
    }
    | {
      readonly type: 'trigger';
      readonly triggerId: number;
      readonly key: string;
      readonly code: string;
      readonly shiftKey: boolean;
      readonly ctrlKey: boolean;
      readonly altKey: boolean;
      readonly metaKey: boolean;
      readonly repeat: boolean;
    };

  /** Focus transition on the editor view. */
  export interface FocusChangeEvent {
    readonly focused: boolean;
  }

  /** Document reference pointing to an external destination, another page, or a tag. */
  export type Reference =
    | { readonly type: 'link'; readonly destination: string; }
    | { readonly type: 'wikilink'; readonly destination: string; readonly alias: string | null; }
    | { readonly type: 'tag'; readonly tag: string; };

  /** Pure-JSON event emitted when an active link, wikilink, or tag reference is clicked. */
  export type ReferenceClickEvent = Reference & {
    readonly modKey: boolean;
  };

  /** Headless document target addressed by editor offset. */
  export type DocumentTarget = { readonly type: 'pos'; readonly pos: EditorLoc; };

  /** Mounted view block target addressed either by live `controlId` or explicit `pos`. */
  export type BlockTarget =
    | DocumentTarget
    | { readonly type: 'control'; readonly controlId: number; };

  /** Headless table row or column target addressed by table offset, axis, and zero-based index. */
  export type DocumentTableAxisTarget = {
    readonly type: 'pos';
    readonly pos: EditorLoc;
    readonly axis: 'row' | 'column';
    readonly index: number;
  };

  /** Mounted table row or column target addressed either by live handle `controlId` or explicit coordinates. */
  export type TableAxisTarget =
    | DocumentTableAxisTarget
    | { readonly type: 'control'; readonly controlId: number; };

  /** Headless table column target addressed by table offset and zero-based column index. */
  export type DocumentTableColumnTarget = {
    readonly type: 'pos';
    readonly pos: EditorLoc;
    readonly index: number;
  };

  /** Mounted table column target addressed either by live column handle `controlId` or explicit coordinates. */
  export type TableColumnTarget =
    | DocumentTableColumnTarget
    | { readonly type: 'control'; readonly controlId: number; };

  /** Shared document and view operations parameterized by headless vs mounted targets. */
  type SharedCommand<
    Block extends BlockTarget,
    Axis extends TableAxisTarget,
    Column extends TableColumnTarget,
  > =
    | { readonly type: 'replace-text'; readonly range: EditorRange; readonly text: string; }
    | { readonly type: 'set-code-block-language'; readonly target: Block; readonly language: string; }
    | { readonly type: 'set-callout-type'; readonly target: Block; readonly calloutType: CalloutType; }
    | { readonly type: 'convert-callout-to-quote'; readonly target: Block; }
    | { readonly type: 'set-frontmatter-value-type'; readonly target: Block; readonly valueType: FrontmatterValueType; }
    | { readonly type: 'set-frontmatter-flow'; readonly target: Block; readonly flow: boolean; }
    | { readonly type: 'insert-frontmatter-entry'; readonly target: Block; readonly side: 'before' | 'after'; }
    | { readonly type: 'move-frontmatter-entry'; readonly target: Block; readonly side: 'before' | 'after'; }
    | { readonly type: 'delete-frontmatter-entry'; readonly target: Block; }
    | { readonly type: 'insert-table-axis'; readonly target: Axis; readonly side: 'before' | 'after'; }
    | { readonly type: 'move-table-axis'; readonly target: Axis; readonly toIndex: number; }
    | { readonly type: 'delete-table-axis'; readonly target: Axis; }
    | { readonly type: 'set-table-column-align'; readonly target: Column; readonly align: TableAlign; };

  /** Pure-JSON document commands runnable headlessly on {@link KagamiState.execute}. */
  export type DocumentCommand = SharedCommand<DocumentTarget, DocumentTableAxisTarget, DocumentTableColumnTarget>;

  /** Pure-JSON commands runnable on a mounted {@link KagamiMD.execute}. */
  export type Command =
    | SharedCommand<BlockTarget, TableAxisTarget, TableColumnTarget>
    | {
      readonly type: 'apply-trigger';
      readonly triggerId: number;
      readonly value: string;
    }
    | {
      readonly type: 'dismiss-trigger';
      readonly triggerId: number;
    };
}
