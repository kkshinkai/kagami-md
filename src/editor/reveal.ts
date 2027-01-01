/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, type StateField, TextSelection, type Transaction } from 'prosemirror-state';
import type { Mapping } from 'prosemirror-transform';
import { Decoration, type DecorationSet, type EditorView } from 'prosemirror-view';
import { keepsFormattedSourceRendered } from '../schema/format.js';
import { Source } from '../source/index.js';
import { focusKey } from '../state/input.js';
import { type Extent, normalizationKey, type Revealing, revealing } from '../state/normalization.js';
import { schema } from '../types/schema.js';
import { decorateBlocks, redrawBlocks, updateBlockDecorations } from './decoration.js';
import type { DOMNode } from './dom.js';
import { renderedSourceInteraction } from './renderedsource.js';

/** A meta character: one that belongs to how something is written, not to what it says. */
export const META = 'md-meta';
/** On the meta characters of a constituent that is revealed. */
export const REVEALED = 'md-revealed';
/** On the source of a constituent that is concealed and has a stand-in in its place. */
export const CONCEALED = 'md-concealed';
/** On what is drawn in the place of a concealed constituent. */
const STAND_IN = 'md-stand-in';
/** On characters shown because a text is pending, and on the closing sequence of a heading. */
const ATX_CLOSING = 'md-atx-closing';
/** On the element that holds a capsule occurrence's opening delimiter. */
export const CAPSULE_START = 'md-capsule-start';

/** Every class this family paints with. Copies of the painted page read this list. */
export const presentationClasses: readonly string[] = [META, REVEALED, CONCEALED, ATX_CLOSING, CAPSULE_START];

/** The current source painting and the geometry retained by a pointer gesture. */
export interface SourcePresentation {
  readonly current: DecorationSet;
  readonly decorations: DecorationSet;
  readonly selection: decorateBlocks.Range | null;
  readonly gesture: Gesture | null;
}

const revealKey = new PluginKey<SourcePresentation>('inline-presentation');

/** Reveal source around the text selection, retaining the painted geometry during a gesture. */
export function reveal(): Plugin<SourcePresentation> {
  const interaction = renderedSourceInteraction();
  return new Plugin({
    key: revealKey,
    view: interaction.view,
    state: revealState(drawSource),
    props: {
      handleDOMEvents: { mousedown: interaction.mousedown },
      decorations(state) { return revealKey.getState(state)?.decorations ?? null; },
    },
  });
}

/** One block's painting, sharing the selection reading made for this pass. */
export type RevealDraw = (
  node: Node,
  position: number,
  state: EditorState,
  editing: TextSelection | null,
  visible: Revealing,
) => readonly Decoration[];

export type RevealRefresh = (
  before: decorateBlocks.Range | null,
  after: decorateBlocks.Range | null,
) => readonly decorateBlocks.Range[];

/** All source presentations share the pointer controller's gesture identity. Rendered
 * content follows document edits while these visibility decorations retain their origin. */
export function revealState(draw: RevealDraw, refresh: RevealRefresh = endpoints, timing: 'transaction' | 'settled' = 'transaction'): StateField<SourcePresentation> {
  return {
    init(_config, state) {
      const selection = sourceEditingSelection(state);
      const visible = revealing(selection);
      const current = decorateBlocks(state.doc, (node, position) => draw(node, position, state, selection, visible));
      return { current, decorations: current, selection, gesture: null };
    },
    apply(transaction, value, before, state) {
      if (timing === 'settled' && !Source.get(state).settled) return value;
      const edit = timing === 'settled' ? Source.settlement(transaction) : undefined;
      const mapping = edit?.mapping ?? transaction.mapping;
      const selection = sourceEditingSelection(state);
      const visible = revealing(selection);
      const paint: decorateBlocks.Draw = (node, position) => draw(node, position, state, selection, visible);
      const pointer = normalizationKey.getState(state);
      const active = pointer?.isPointerActive || pointer?.isPointerSelecting;
      const mappedSelection = edit || active ? mapRange(value.selection, mapping) : null;
      // A remote edit can move both endpoints without changing which source is visible.
      const unchanged = edit && mappedSelection?.from === selection?.from && mappedSelection?.to === selection?.to;
      const current = edit
        ? redrawBlocks(value.current, state.doc, edit, paint, unchanged ? [] : refresh(mappedSelection, selection))
        : updateBlockDecorations(value.current, transaction, paint, refreshRanges(before, state, selection, transaction, refresh));
      let gesture = value.gesture?.map(mapping, state.doc) ?? null;
      if (!active) {
        return { current, decorations: current, selection, gesture };
      }
      const mapped = value.decorations.map(mapping, state.doc);
      if (pointer.presentationId && gesture?.id !== pointer.presentationId) {
        gesture = new Gesture(pointer.presentationId, mapped, mappedSelection);
      }
      return {
        current,
        gesture,
        decorations: gesture ? gesture.origin : mapped,
        selection: gesture ? gesture.selection : mappedSelection,
      };
    },
  };
}

class Gesture {
  constructor(
    readonly id: number,
    readonly origin: DecorationSet,
    readonly selection: decorateBlocks.Range | null,
  ) {}

  map(mapping: Mapping, doc: Node): Gesture {
    return new Gesture(this.id, this.origin.map(mapping, doc), mapRange(this.selection, mapping));
  }
}

/** Map both selection edges outward so inserted text remains in the affected field. */
export function mapRange(range: decorateBlocks.Range | null, mapping: Mapping): decorateBlocks.Range | null {
  if (!range) return null;
  return { from: mapping.map(range.from, -1), to: mapping.map(range.to, 1) };
}

function refreshRanges(
  before: EditorState,
  state: EditorState,
  selection: TextSelection | null,
  transaction: Transaction,
  refresh: RevealRefresh,
): readonly decorateBlocks.Range[] {
  const old = sourceEditingSelection(before);
  const same = old === selection || old !== null && selection !== null && old.eq(selection);
  if (same && focusKey.getState(before) === focusKey.getState(state)) return [];
  return refresh(mapRange(old, transaction.mapping), selection);
}

function endpoints(before: decorateBlocks.Range | null, after: decorateBlocks.Range | null): decorateBlocks.Range[] {
  const result: decorateBlocks.Range[] = [];
  for (const range of [before, after]) {
    if (!range) continue;
    result.push({ from: range.from, to: range.from });
    if (range.to !== range.from) result.push({ from: range.to, to: range.to });
  }
  return result;
}

/** Block source is visible throughout a selected range; only its changed coverage is redrawn. */
export function selectedBlocks(before: decorateBlocks.Range | null, after: decorateBlocks.Range | null): readonly decorateBlocks.Range[] {
  if (!before) return after ? [after] : [];
  if (!after) return [before];
  if (before.to < after.from || after.to < before.from) return [before, after];
  return [
    { from: Math.min(before.from, after.from), to: Math.max(before.from, after.from) },
    { from: Math.min(before.to, after.to), to: Math.max(before.to, after.to) },
  ];
}

/** Structural selections and explicit rendered formatting have no source-editing endpoints. */
export function sourceEditingSelection(state: EditorState): TextSelection | null {
  if (keepsFormattedSourceRendered(state) || !(state.selection instanceof TextSelection)) return null;
  return state.selection;
}

function drawSource(
  node: Node,
  position: number,
  state: EditorState,
  editing: TextSelection | null,
  visible: Revealing,
): Decoration[] {
  const end = position + node.nodeSize;
  const ranges: Extent[] = [];
  for (const constituent of visible.constituents) {
    for (const range of constituent.meta) {
      if (
        range.from >= position && range.to <= end &&
        !ranges.some(other => other.from === range.from && other.to === range.to)
      ) ranges.push(range);
    }
  }
  const decorations = ranges.sort((a, b) => a.from - b.from || a.to - b.to)
    .map(range => Decoration.inline(range.from, range.to, { class: REVEALED }));
  const head = editing?.$head;
  if (
    !head || focusKey.getState(state)?.focused === false || head.pos < position || head.pos >= end ||
    head.parent.type !== schema.nodes.heading || head.parent.attrs.form !== 'atx'
  ) return decorations;
  head.parent.forEach((child, offset) => {
    if (!schema.marks.atxClosingSequence.isInSet(child.marks)) return;
    decorations.push(Decoration.inline(head.start() + offset, head.start() + offset + child.nodeSize, { class: ATX_CLOSING }));
  });
  return decorations;
}

/** A stand-in is beside the source and outside all of its mark spans, so composition
 * cannot take the stand-in off the page while the constituent's source is concealed. */
export function standIn(
  position: number,
  draw: (view: EditorView, getPos: () => number | undefined) => HTMLElement,
  options: standIn.Options,
): Decoration {
  return Decoration.widget(position, (view, getPos) => {
    const dom = draw(view, getPos);
    dom.classList.add(STAND_IN);
    return dom;
  }, { ...options, marks: [] });
}

export namespace standIn {
  export interface Options {
    readonly key: string;
    readonly side: number;
    readonly ignoreSelection?: boolean;
    readonly relaxedSide?: boolean;
    readonly stopEvent?: (event: Event) => boolean;
    readonly destroy?: (node: DOMNode) => void;
    readonly [property: string]: unknown;
  }
}
