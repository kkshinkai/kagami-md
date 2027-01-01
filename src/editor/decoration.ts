/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { type Decoration, DecorationSet } from 'prosemirror-view';
import { changedRanges, type Changes, textblocksBetween } from '../state/changes.js';

/** Draw the document's textblocks, including YAML fields, into one persistent decoration set. */
export function decorateBlocks(doc: Node, draw: decorateBlocks.Draw): DecorationSet {
  const decorations: Decoration[] = [];
  textblocksBetween(doc, 0, doc.content.size, (block, position) => decorations.push(...draw(block, position, DecorationSet.empty)));
  return DecorationSet.create(doc, decorations);
}

export namespace decorateBlocks {
  export interface Range {
    readonly from: number;
    readonly to: number;
  }

  /** Removed specs include widgets lost to the mapping and those replaced by a redraw. */
  export type OnRemove = (spec: Record<string, unknown>) => void;

  /** Positions are absolute; previous decorations have already followed the transaction. */
  export type Draw = (block: Node, position: number, previous: DecorationSet) => readonly Decoration[];
}

/**
 * Map the painting, then draw again the blocks the edit changed and those the feature's
 * requested ranges reach. The changed blocks are found from the edit's ranges; no other block
 * is visited.
 */
export function updateBlockDecorations(
  value: DecorationSet,
  tr: Transaction,
  draw: decorateBlocks.Draw,
  refresh: readonly decorateBlocks.Range[] = [],
  onRemove?: decorateBlocks.OnRemove,
): DecorationSet {
  if (!tr.docChanged && !refresh.length) return value;
  return redrawBlocks(value, tr.doc, changedRanges(tr.steps, tr.mapping), draw, refresh, onRemove);
}

/** Draw from a single transaction or the net ranges of an edit and its corrections. */
export function redrawBlocks(
  value: DecorationSet,
  doc: Node,
  { ranges, mapping }: Changes,
  draw: decorateBlocks.Draw,
  refresh: readonly decorateBlocks.Range[] = [],
  onRemove?: decorateBlocks.OnRemove,
): DecorationSet {
  const previous = value.map(mapping, doc, onRemove && { onRemove });
  const drawn = new Map<number, Node>();
  const add = (node: Node, position: number) => drawn.set(position, node);
  for (const change of ranges) textblocksBetween(doc, change.start, change.end, add);
  // A requested range also reaches the block that starts where it ends.
  for (const range of refresh) textblocksBetween(doc, range.from, Math.min(range.to + 1, doc.content.size), add);
  const removed: Decoration[] = [];
  const added: Decoration[] = [];
  for (const [position, block] of drawn) {
    const end = position + block.nodeSize;
    for (const decoration of previous.find(position, end)) {
      if (decoration.from < position || decoration.from >= end) continue;
      removed.push(decoration);
      onRemove?.(decoration.spec);
    }
    added.push(...draw(block, position, previous));
  }
  return previous.remove(removed).add(doc, added);
}
