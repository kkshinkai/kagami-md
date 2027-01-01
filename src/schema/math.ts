/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import katex from 'katex';
import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, type TextSelection } from 'prosemirror-state';
import { Decoration, type DecorationSet, type ViewMutationRecord } from 'prosemirror-view';
import { type BlockView, type HandleTarget, registerBlockView } from '../editor/blockview.js';
import { decorateBlocks, updateBlockDecorations } from '../editor/decoration.js';
import { PluginDesc } from '../editor/plugin.js';
import { registerRenderedSource } from '../editor/renderedsource.js';
import { CONCEALED, REVEALED, revealState, selectedBlocks, type SourcePresentation, standIn } from '../editor/reveal.js';
import { MarkRun } from '../state/markrun.js';
import { isRevealed, type Revealing } from '../state/normalization.js';

/** Render TeX beside its editable source. */
export function math(): PluginDesc[] {
  return [
    PluginDesc.view(mathViews),
    PluginDesc.viewState(mathPresentation),
  ];
}

export interface MathFormula {
  readonly from: number;
  readonly to: number;
  readonly bodyFrom: number;
  readonly bodyTo: number;
  readonly delimiter: string;
  readonly value: string;
}

/** The formula occurrences in a textblock whose content starts at the given position. */
export function mathFormulas(node: Node, start: number): MathFormula[] {
  if (node.type.spec.code) return [];
  const { inlineMath, meta } = node.type.schema.marks;
  return MarkRun.read(node, type => type === inlineMath).map(run => {
    let delimiter = '';
    let bodyFrom = run.to;
    let bodyTo = run.to;
    run.forEach((piece, offset) => {
      if (meta!.isInSet(piece.marks)) {
        if (bodyFrom === run.to) delimiter += piece.text ?? '\n';
      } else {
        if (bodyFrom === run.to) bodyFrom = offset;
        bodyTo = offset + piece.nodeSize;
      }
    });
    return {
      from: start + run.from,
      to: start + run.to,
      bodyFrom: start + bodyFrom,
      bodyTo: start + bodyTo,
      delimiter,
      value: run.mark.attrs.math,
    };
  });
}

/** Create a noneditable preview; untrusted TeX never becomes raw HTML. */
export function mathPreview(value: string, display: boolean, document: Document): HTMLElement {
  const element = document.createElement(display ? 'div' : 'span');
  element.className = 'md-math-preview';
  element.contentEditable = 'false';
  render(element, value, display);
  return element;
}

/** Present formulas without replacing their source positions in the document. */
function mathPresentation(): Plugin<MathPresentation> {
  const source = revealState(drawSource, selectedBlocks);
  return new Plugin({
    key: presentationKey,
    state: {
      init(config, state) {
        const value = source.init(config, state);
        const previews = decorateBlocks(state.doc, (node, position) => drawPreviews(node, position, value.decorations));
        return { ...value, previews };
      },
      apply(tr, value, before, state) {
        const next = source.apply(tr, value, before, state);
        const refresh: decorateBlocks.Range[] = [];
        if (
          value.decorations !== next.decorations || value.selection?.from !== next.selection?.from ||
          value.selection?.to !== next.selection?.to
        ) {
          if (value.selection) {
            const from = tr.mapping.map(value.selection.from, -1);
            const to = tr.mapping.map(value.selection.to, 1);
            refresh.push({ from, to: from }, { from: to, to });
          }
          if (next.selection) {
            refresh.push({ from: next.selection.from, to: next.selection.from });
            refresh.push({ from: next.selection.to, to: next.selection.to });
          }
        }
        const previews = updateBlockDecorations(value.previews, tr, (node, position) => drawPreviews(node, position, next.decorations), refresh);
        return { ...next, previews };
      },
    },
    props: { decorations: state => presentationKey.getState(state)?.decorations },
  });
}

/** Math blocks render a KaTeX preview alongside their editable TeX source. */
function mathViews(): Plugin {
  return new Plugin({
    props: {
      // ProseMirror combines the two decoration trees at the parent being drawn.
      decorations: state => presentationKey.getState(state)?.previews,
      nodeViews: {
        mathBlock(node, view, getPos) {
          return registerBlockView(node, new MathView(node, view.dom.ownerDocument, getPos));
        },
      },
    },
  });
}

interface MathPresentation extends SourcePresentation {
  readonly previews: DecorationSet;
}

const presentationKey = new PluginKey<MathPresentation>('math-presentation');

function render(element: HTMLElement, value: string, displayMode: boolean): void {
  katex.render(value, element, { displayMode, throwOnError: false, trust: false, strict: 'ignore' });
  element.setAttribute('role', 'math');
  element.setAttribute('aria-label', value || 'Empty formula');
}

/** The node view owns a preview beside ProseMirror's editable code content. */
class MathView implements BlockView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly preview: HTMLElement;
  private retired = false;

  constructor(private node: Node, document: Document, getPos: () => number | undefined) {
    const dom = this.dom = document.createElement('div');
    dom.className = 'md-math-block';
    dom.dataset.mathBlock = 'true';
    const preview = this.preview = mathPreview(node.textContent, true, document);
    const source = document.createElement('pre');
    source.className = 'md-math-source';
    this.contentDOM = source.appendChild(document.createElement('code'));
    dom.append(preview, source);
    registerRenderedSource(preview, () => {
      if (this.retired) return undefined;
      const position = getPos();
      if (position === undefined) return undefined;
      return { from: position, to: position + this.node.nodeSize, entry: position + 1 };
    }, true);
  }

  get box(): HTMLElement { return this.dom; }
  get content(): HTMLElement { return this.dom; }
  get handle(): HandleTarget { return { kind: 'box', target: this.preview }; }

  update(node: Node): boolean {
    if (node.type !== this.node.type) return false;
    if (this.node.textContent !== node.textContent) render(this.preview, node.textContent, true);
    this.node = node;
    return true;
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return this.preview.contains(mutation.target);
  }

  destroy(): void { this.retired = true; }
}

class MathSource {
  readonly decorations: Decoration[] = [];
  constructor(readonly selection: TextSelection | null, readonly visible: Revealing) {}

  read(node: Node, position: number): void {
    if (node.type === node.type.schema.nodes.mathBlock) {
      const end = position + node.nodeSize;
      if (this.selection && this.selection.from <= end - 1 && this.selection.to >= position + 1) {
        this.decorations.push(Decoration.node(position, end, { class: 'md-math-editing' }));
      }
    } else {
      for (const formula of mathFormulas(node, position + 1)) {
        if (isRevealed(this.visible, formula)) {
          this.decorations.push(Decoration.inline(formula.from, formula.bodyFrom, { class: REVEALED }));
          this.decorations.push(Decoration.inline(formula.bodyTo, formula.to, { class: REVEALED }));
        } else {
          this.decorations.push(Decoration.inline(formula.from, formula.to, { class: CONCEALED }, { concealed: true }));
        }
      }
    }
  }
}

function drawSource(node: Node, position: number, _state: EditorState, selection: TextSelection | null, visible: Revealing): Decoration[] {
  const source = new MathSource(selection, visible);
  source.read(node, position);
  return source.decorations;
}

function drawPreviews(node: Node, position: number, source: DecorationSet): Decoration[] {
  return mathFormulas(node, position + 1).map(formula => {
    const { from, to, bodyFrom, delimiter, value } = formula;
    const revealed = !source.find(from, to, spec => spec.concealed === true)
      .some(range => range.from <= from && range.to >= to);
    // A gesture may freeze source visibility; preview glyphs still follow the current TeX.
    return standIn(to, (view, getPos) => {
      const element = mathPreview(value, false, view.dom.ownerDocument);
      element.classList.toggle('md-math-live-preview', revealed);
      registerRenderedSource(element, () => {
        const at = getPos();
        if (at === undefined) return undefined;
        return { from: at - (to - from), to: at, entry: at - (to - bodyFrom) };
      }, true);
      return element;
    }, { side: 1, ignoreSelection: true, key: `math:${from}:${delimiter}:${value}:${revealed}` });
  });
}
