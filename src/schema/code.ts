/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type Command as PMCommand, type EditorState, NodeSelection, Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView, type ViewMutationRecord } from 'prosemirror-view';
import { type BlockView, editableControls, registerBlockView } from '../editor/blockview.js';
import { decorateBlocks, redrawBlocks } from '../editor/decoration.js';
import type { DOMNode } from '../editor/dom.js';
import type { KagamiMD } from '../editor/editor.js';
import { CodeLanguages, Highlighter, TokenLines } from '../editor/highlight.js';
import { HighlightView, TokenColors } from '../editor/highlightview.js';
import { routeHistoryKey } from '../editor/input.js';
import { PluginDesc } from '../editor/plugin.js';
import { elementRect, type RegisteredControl, syncControlExpanded, unregisteredControl } from '../editor/widget.js';
import type { EditorLoc } from '../source/index.js';
import { changedRanges } from '../state/changes.js';
import { isolateHistory } from '../state/history.js';
import { canRunCommand } from '../state/input.js';
import { isCodeLanguage } from '../syntax/index.js';
import { update } from '../transform/transform.js';
import { schema } from '../types/schema.js';

/** Code bodies, their language label, syntax colors, and isolated indentation edits. */
export function codeBlock(): PluginDesc[] {
  return [
    PluginDesc.viewState(codeHighlightState),
    PluginDesc.view(editor => codeBlockView(undefined, editor)),
  ];
}

/** Only unfinished blocks need an address. Completed colors follow the editor's
 * mapping. Even an empty result retires the request until the next edit. */
interface CodeHighlights {
  readonly pending: DecorationSet;
  readonly decorations: DecorationSet;
}

const highlightKey = new PluginKey<CodeHighlights>('code-block');

/** A node decoration tells just its own code view that it needs new colors.
 * It contributes no attributes to the DOM. */
function pendingBlock(node: Node, pos: number): Decoration {
  return Decoration.node(pos, pos + node.nodeSize, {}, { node });
}

function requestCode(node: Node, pos: number): Decoration[] {
  return node.type === schema.nodes.codeBlock ? [pendingBlock(node, pos)] : [];
}

/** An edit invalidates colors in just the textblocks it touched. A late result
 * must still have the same immutable block in this view's pending set. */
export function codeHighlightState(): Plugin<CodeHighlights> {
  return new Plugin<CodeHighlights>({
    key: highlightKey,
    state: {
      init(_, state) {
        return { pending: decorateBlocks(state.doc, requestCode), decorations: DecorationSet.empty };
      },
      apply(tr, value) {
        if (tr.docChanged) {
          const changes = changedRanges(tr.steps, tr.mapping);
          const colors = new TokenColors(value.decorations.map(changes.mapping, tr.doc), 'md-code-block-token');
          const pending = redrawBlocks(value.pending, tr.doc, changes, (node, pos) => {
            colors.clear(pos, pos + node.nodeSize, span => node.type !== schema.nodes.codeBlock || span.spec.owner !== node.attrs.language);
            return requestCode(node, pos);
          });
          return { pending, decorations: colors.apply(tr.doc) };
        }
        const results = tr.getMeta(highlightKey) as ReadonlyMap<Decoration, readonly Highlighter.Token[]> | undefined;
        if (!results) return value;
        const colors = new TokenColors(value.decorations, 'md-code-block-token');
        for (const [block, tokens] of results) {
          const node: Node = block.spec.node;
          colors.paint(block.from + 1, block.to - 1, node.attrs.language, tokens);
        }
        return { pending: value.pending.remove(Array.from(results.keys())), decorations: colors.apply(tr.doc) };
      },
    },
    props: { decorations(state) { return highlightKey.getState(state)!.decorations; } },
  });
}

/** The active touch toolbar belongs to the code block at the selection. */
function activeCode(state: EditorState, pending: DecorationSet): DecorationSet {
  const selection = state.selection;
  const { $from, $to } = selection;
  let position: number;
  if (selection instanceof NodeSelection && selection.node.type === schema.nodes.codeBlock)
    position = selection.from;
  else if ($from.sameParent($to) && $from.parent.type === schema.nodes.codeBlock)
    position = $from.before();
  else return pending;
  const end = position + state.doc.nodeAt(position)!.nodeSize;
  return pending.add(state.doc, [Decoration.node(position, end, { 'data-active': 'true' })]);
}

/** Each native view owns its code DOM and asynchronous highlighting work. */
export function codeBlockView(
  highlighter: () => Highlighter = Highlighter.acquire,
  editor?: KagamiMD,
): Plugin {
  const labels = new Set<CodeView>();
  const changed = new Set<CodeView>();

  return new Plugin({
    props: {
      decorations(state) {
        const pending = highlightKey.getState(state)!.pending;
        return editor?.isReadOnly() ? pending : activeCode(state, pending);
      },
      nodeViews: {
        codeBlock(node, view, getPos, decorations) {
          const label = new CodeView(node, view, getPos, decorations, changed, () => labels.delete(label), editor);
          labels.add(label);
          return registerBlockView(node, label);
        },
      },
    },
    view(view) {
      const lease = editor?.highlighter ?? highlighter();
      const updateControls = editableControls(view, labels);
      const colors = new HighlightView<CodeView>(
        view,
        lease,
        results => {
          const finished = new Map<Decoration, readonly Highlighter.Token[]>();
          for (const [label, tokens] of results) {
            const pos = label.getPos();
            if (pos === undefined) continue;
            finished.set(pendingBlock(label.node, pos), tokens);
          }
          if (finished.size) view.dispatch(view.state.tr.setMeta('addToHistory', false).setMeta(highlightKey, finished));
        },
      );
      function refresh(blocks: ReadonlySet<CodeView>): void {
        for (const block of blocks) {
          if (block.view !== view) continue;
          changed.delete(block);
          block.highlight(colors);
        }
        colors.update();
      }

      // ProseMirror constructs the initial node views before the plugin view.
      refresh(labels);
      return {
        update() {
          updateControls();
          refresh(changed);
        },
        destroy() {
          colors.destroy();
          if (!editor) lease.dispose();
        },
      };
    },
  });
}

/** Choose a language and let structure assign the fence its meaning needs. */
export function setCodeLanguage(position: number, language: string | null): PMCommand {
  return (state, dispatch, view) => {
    if (view?.editable === false || position < 0 || position >= state.doc.content.size) return false;
    const block = state.doc.nodeAt(position);
    if (block?.type !== schema.nodes.codeBlock || language !== null && !isCodeLanguage(language)) return false;
    // Markdown has no metadata slot without a preceding language. Preserve metadata by spelling
    // the plain-text choice explicitly, so reload cannot reinterpret metadata as the language.
    const value = language === null && block.attrs.meta ? 'text' : language;
    if (block.attrs.language === value || !dispatch) return true;
    const transaction = isolateHistory(state.tr);
    update(transaction, position, { language: value });
    dispatch(transaction);
    return true;
  };
}

/** Tab edits the touched lines. A range ending at a line start excludes that line. */
export function indentCodeBlock(direction: 'indent' | 'dedent'): PMCommand {
  return (state, dispatch, view) => {
    if (view?.editable === false) return false;
    const selection = codeSelection(state);
    if (!selection) return false;
    if (!dispatch) return true;
    const from = selection.$from;
    const text = from.parent.textContent;
    const last = lineStart(text, selection.empty ? selection.$to.parentOffset : selection.$to.parentOffset - 1);
    const starts: number[] = [];
    for (let start = lineStart(text, from.parentOffset); start <= last;) {
      starts.push(start);
      if (start === last) break;
      start = text.indexOf('\n', start) + 1;
    }
    const transaction = state.tr;
    for (const start of starts.reverse()) {
      if (direction === 'indent') {
        const offset = selection.empty && /^[ \t]*$/.test(text.slice(start, from.parentOffset))
          ? from.parentOffset : start;
        transaction.insertText('  ', from.start() + offset, from.start() + offset);
      } else {
        const length = indentation(text, start);
        if (length) transaction.insertText('', from.start() + start, from.start() + start + length);
      }
    }
    if (transaction.docChanged) dispatch(isolateHistory(transaction).scrollIntoView());
    return true;
  };
}

/** Enter copies only the indentation before the first endpoint of the selection. */
export const enterInCode: PMCommand = (state, dispatch, view) => {
  if (view?.editable === false) return false;
  const selection = codeSelection(state);
  if (!selection) return false;
  const from = selection.$from;
  const text = from.parent.textContent;
  const prefix = text.slice(lineStart(text, from.parentOffset), from.parentOffset);
  if (dispatch) dispatch(state.tr.insertText('\n' + /^[ \t]*/.exec(prefix)![0]).scrollIntoView());
  return true;
};

function codeSelection(state: EditorState): TextSelection | null {
  const selection = state.selection;
  if (
    !(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to) ||
    selection.$from.parent.type !== schema.nodes.codeBlock
  ) return null;
  return selection;
}

function lineStart(text: string, position: number): number {
  return position === 0 ? 0 : text.lastIndexOf('\n', position - 1) + 1;
}

function indentation(text: string, start: number): number {
  if (text[start] === '\t') return 1;
  if (text[start] !== ' ') return 0;
  return text[start + 1] === ' ' ? 2 : 1;
}

/** ProseMirror keeps the code content while the language label updates around it. */
class CodeView implements BlockView {
  readonly dom: HTMLDivElement;
  readonly contentDOM: HTMLElement;
  private readonly toolbar: HTMLDivElement;
  private readonly button: HTMLButtonElement;
  private readonly label: HTMLSpanElement;
  private readonly pre: HTMLPreElement;
  private readonly control: RegisteredControl;
  private destroyed = false;
  private readonly lines = new TokenLines();
  private pending = false;
  private colors?: HighlightView<CodeView>;

  /** Mount the language control beside the editable code and bind its lifetime to this block. */
  constructor(
    public node: Node,
    readonly view: EditorView,
    readonly getPos: () => number | undefined,
    decorations: readonly Decoration[],
    private readonly changed: Set<CodeView>,
    private readonly remove: () => void,
    private readonly editor?: KagamiMD,
  ) {
    const document = view.dom.ownerDocument;
    this.dom = document.createElement('div');
    this.dom.className = 'md-code-block';
    this.toolbar = this.dom.appendChild(document.createElement('div'));
    this.toolbar.className = 'md-code-block-toolbar';
    this.toolbar.contentEditable = 'false';
    this.button = this.toolbar.appendChild(document.createElement('button'));
    this.button.type = 'button';
    this.button.className = 'code-language-button';
    this.label = this.button.appendChild(document.createElement('span'));
    this.button.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>');
    this.control = editor ? editor.widgets.registerControl({
      element: () => (this.destroyed || this.view.isDestroyed ? null : this.button),
      pos: () => (this.destroyed || this.view.isDestroyed ? undefined : this.getPos()),
      setExpanded: (expanded, controlsId) => {
        if (!this.destroyed) syncControlExpanded(this.button, expanded, controlsId);
      },
    }) : unregisteredControl;
    this.button.onclick = () => this.activateLanguageControl();
    this.button.onkeydown = event => {
      if (!view.isDestroyed && routeHistoryKey(view, event)) event.stopPropagation();
    };
    this.pre = this.dom.appendChild(document.createElement('pre'));
    this.pre.spellcheck = false;
    this.contentDOM = this.pre.appendChild(document.createElement('code'));
    this.update(node, decorations);
  }

  /** Emit pure-JSON `code-block-language` click with live control ID, position, and rect. */
  private activateLanguageControl(): void {
    const { editor, view } = this;
    if (this.destroyed || view.isDestroyed || !canRunCommand(view.state, view)) return;
    const pos = this.getPos();
    if (!editor || editor.isDisposed() || pos === undefined) return;
    editor.widgets.clickControl(Object.freeze({
      type: 'code-block-language',
      controlId: this.control.id,
      pos: pos as EditorLoc,
      rect: elementRect(this.button),
      language: this.language.value,
    }));
  }

  get box(): HTMLElement { return this.dom; }
  get content(): HTMLElement { return this.pre; }

  private get language(): KagamiMD.CodeBlockLanguageChoice {
    const value: string = this.node.attrs.language ?? '';
    const languages = this.editor?.codeLanguages ?? CodeLanguages.builtIn;
    return languages.get(value)?.choice ?? { value, label: value };
  }

  /** Update the label when the language or the view's editability changes. */
  sync(): void {
    const value: string | null = this.node.attrs.language;
    if (value) this.pre.dataset.lang = value;
    else this.pre.removeAttribute('data-lang');
    this.button.disabled = !this.view.editable;
    const { label } = this.language;
    if (this.label.textContent !== label) this.label.textContent = label;
    const accessibleLabel = `Code block language: ${label}`;
    if (this.button.getAttribute('aria-label') !== accessibleLabel) this.button.setAttribute('aria-label', accessibleLabel);
  }

  /** Reuse the DOM wrapper across `codeBlock` updates so selection and code content stay intact. */
  update(node: Node, decorations: readonly Decoration[]): boolean {
    if (node.type !== this.node.type) return false;
    const pending = decorations.some(decoration => decoration.spec.node === node);
    if (this.pending !== pending || this.node !== node) this.changed.add(this);
    if (this.node.attrs.language !== node.attrs.language || !node.content.size) this.lines.clear();
    this.node = node;
    this.pending = pending;
    this.sync();
    return true;
  }

  /** The plugin owns the queue. A block can withdraw its request on removal. */
  highlight(colors: HighlightView<CodeView>): void {
    this.colors = this.pending ? colors : undefined;
    if (this.pending) colors.request(this, (lease, signal) => lease.highlight(this.node.textContent, this.node.attrs.language, signal, this.lines));
    else colors.cancel(this);
  }

  /** Isolate button events from ProseMirror's editor view; Undo/Redo keys route through `button.onkeydown`. */
  stopEvent(event: Event): boolean {
    return this.button.contains(event.target as DOMNode);
  }

  /** Ignore toolbar, touch activation and language mutations outside the editable code element. */
  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return mutation.type !== 'selection' && (this.toolbar.contains(mutation.target) ||
      mutation.type === 'attributes' && mutation.target === this.pre && mutation.attributeName === 'data-lang' ||
      mutation.type === 'attributes' && mutation.target === this.dom && mutation.attributeName === 'data-active');
  }

  /** Release listener callbacks and unregister this view from `codeBlockView`. */
  destroy(): void {
    this.destroyed = true;
    this.changed.delete(this);
    this.colors?.cancel(this);
    this.colors = undefined;
    this.lines.clear();
    this.control.dispose();
    this.remove();
    this.button.onclick = null;
    this.button.onkeydown = null;
  }
}
