/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { IDisposable } from '@llvkagami/lifecycle';
import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, type DecorationSet, type ViewMutationRecord } from 'prosemirror-view';
import { type BlockView, type HandleTarget, registerBlockView } from '../editor/blockview.js';
import { decorateBlocks, redrawBlocks } from '../editor/decoration.js';
import type { DOMNode } from '../editor/dom.js';
import type { KagamiMD } from '../editor/editor.js';
import { registerRenderedSource } from '../editor/renderedsource.js';
import { standIn } from '../editor/reveal.js';
import { Source } from '../source/index.js';
import { FormulaIndex } from '../state/formulas.js';

const previewKey = new PluginKey<DecorationSet>('formula-previews');

/** Mount results from the settled index independently of source visibility and highlighting. */
export function formulaPreviews(renderer: KagamiMD.Formula): Plugin<DecorationSet> {
  const results = new Presentations(renderer);

  /** Each decoration carries just the occurrence and local geometry, never an absolute source position. */
  function draw(state: EditorState): decorateBlocks.Draw {
    const index = FormulaIndex.get(state);
    return (_, position) => index.at(position).map(({ value, from, to, entry }) => {
      switch (value.type) {
        case 'block':
          return Decoration.node(position + from, position + to, {}, { formula: value });
        case 'inline':
          return standIn(position + to, (view, getPos) => {
            const preview = createPreview(view.dom.ownerDocument, 'span');
            registerRenderedSource(preview, () => {
              const end = getPos();
              if (end !== undefined) return { from: end - (to - from), to: end, entry: end - (to - entry) };
              return undefined;
            }, true);
            results.attach(value, preview);
            return preview;
          }, {
            key: `formula:${value.id}:${to - from}:${to - entry}:${value.source}`,
            // The result belongs to the preceding source. Text composed at
            // its right edge must start and stay on the far side of the widget.
            side: -1,
            ignoreSelection: true,
            destroy: node => results.release(value, node),
          });
      }
    });
  }

  return new Plugin({
    key: previewKey,
    view: () => results,
    state: {
      init: (_, state) => decorateBlocks(state.doc, draw(state)),
      apply(tr, previous, _, state) {
        const edit = Source.settlement(tr);
        return edit ? redrawBlocks(previous, state.doc, edit, draw(state)) : previous;
      },
    },
    props: {
      decorations: state => previewKey.getState(state),
      nodeViews: {
        expressionBlock(node, view, getPos, decorations) {
          return registerBlockView(node, new FormulaView(node, view.dom.ownerDocument, getPos, results, decorations));
        },
      },
    },
  });
}

/** Keep the root and the host's styles with the target across widget redraws.
 * Neither the editor's mutation observers nor its scroll listeners cross this root. */
class Presentation {
  readonly host: HTMLElement;
  private readonly handle: IDisposable | void;

  constructor(preview: HTMLElement, renderer: KagamiMD.Formula, readonly value: KagamiMD.Formula.Occurrence) {
    const document = preview.ownerDocument;
    const tag = value.type === 'inline' ? 'span' : 'div';
    this.host = document.createElement(tag);
    const root = this.host.attachShadow({ mode: 'open' });
    const target = root.appendChild(document.createElement(tag));
    if (value.type === 'block') target.style.overflowX = 'auto';
    preview.replaceChildren(this.host);
    this.handle = renderer.mount(value, target);
  }

  /** Release the handle for this exact mount. */
  dispose(): void {
    this.handle?.dispose();
  }
}

/** Each view owns one presentation per occurrence, independent of the lifetime
 * of the node view or widget that currently shows it. */
class Presentations {
  private readonly mounted = new Map<number, Presentation>();
  private readonly removed = new Set<number>();

  constructor(private readonly renderer: KagamiMD.Formula) {}

  /** Move a retained host or replace its handle before showing a new revision. */
  attach(value: KagamiMD.Formula.Occurrence, preview: HTMLElement): void {
    const existing = this.mounted.get(value.id);
    this.removed.delete(value.id);
    if (existing?.value === value) {
      preview.replaceChildren(existing.host);
    } else {
      existing?.dispose();
      this.mounted.set(value.id, new Presentation(preview, this.renderer, value));
    }
  }

  /** Only the shell still holding the host may retire it. */
  release(value: KagamiMD.Formula.Occurrence, node: DOMNode): void {
    if (this.mounted.get(value.id)?.host.parentNode === node) this.removed.add(value.id);
  }

  /** Wait for the entire view update before retiring an occurrence. Its new
   * shell may be drawn before or after the old one goes away. */
  update(): void {
    for (const id of this.removed) {
      const item = this.mounted.get(id)!;
      this.mounted.delete(id);
      item.dispose();
    }
    this.removed.clear();
  }

  /** Detaching the editor releases even results whose removal was deferred. */
  destroy(): void {
    for (const item of this.mounted.values()) item.dispose();
    this.mounted.clear();
    this.removed.clear();
  }
}

/** Kagami owns this shell and its measurement. All descendants are local to the host. */
function createPreview(document: Document, tag: 'div' | 'span'): HTMLElement {
  const preview = document.createElement(tag);
  preview.className = 'md-expression-preview';
  preview.contentEditable = 'false';
  return preview;
}

/** Keep ProseMirror's literal content DOM mounted beside the independent block result. */
class FormulaView implements BlockView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  private readonly preview: HTMLElement;
  private value?: KagamiMD.Formula.Occurrence;

  constructor(
    private node: Node,
    document: Document,
    getPos: () => number | undefined,
    private readonly results: Presentations,
    decorations: readonly Decoration[],
  ) {
    this.dom = document.createElement('div');
    this.dom.className = 'md-expression-block';
    this.preview = createPreview(document, 'div');
    const source = document.createElement('pre');
    source.className = 'md-expression-source';
    this.contentDOM = source.appendChild(document.createElement('code'));
    this.dom.append(this.preview, source);
    registerRenderedSource(this.preview, () => {
      const at = getPos();
      if (at === undefined || !this.value) return undefined;
      return { from: at, to: at + this.node.nodeSize, entry: at + 1 };
    }, true);
    this.update(node, decorations);
  }

  get box(): HTMLElement { return this.dom; }
  get content(): HTMLElement { return this.dom; }
  get handle(): HandleTarget { return { kind: 'box', target: this.preview }; }

  /** A fresh target also isolates any late writes by the old renderer. */
  update(node: Node, decorations: readonly Decoration[]): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    const value: KagamiMD.Formula.Occurrence | undefined = decorations.find(d => d.spec.formula)?.spec.formula;
    if (value && this.value !== value) {
      this.destroy();
      this.value = value;
      this.results.attach(value, this.preview);
    }
    return true;
  }

  /** Mutations outside the source do not describe editor input. */
  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return this.preview.contains(mutation.target);
  }

  /** Release the shell. A moved block may already have claimed its result. */
  destroy(): void {
    if (this.value) this.results.release(this.value, this.preview);
    this.value = undefined;
  }
}
