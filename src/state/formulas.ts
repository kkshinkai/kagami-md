/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey } from 'prosemirror-state';
import type { Mapping } from 'prosemirror-transform';
import type { KagamiMD } from '../editor/editor.js';
import { Sequence, Source } from '../source/index.js';
import { type Change, textblocksBetween } from './changes.js';
import { MarkRun } from './markrun.js';

/** Coordinates relative to the textblock. A shift of the block changes none of them. */
interface FormulaRange {
  readonly from: number;
  readonly to: number;
  /** Only the opening delimiter carries the occurrence across edits. */
  readonly openingEnd: number;
  /** The first editable body position, past any opening padding. */
  readonly entry: number;
  /** Offsets in the host input preceded by an extra editor character. */
  readonly gaps: readonly number[] | null;
  readonly value: KagamiMD.Formula.Occurrence;
}

/** The two measures locate a block by editor position and count occurrences before it. */
interface Group {
  readonly size: number;
  readonly length: number;
  readonly ranges: readonly FormulaRange[];
}

/** One opening or closing token outside a textblock. Wrapping a range
 * inserts just these units on either side of the unchanged sequence. */
const boundary: Group = { size: 1, length: 0, ranges: [] };

const key = new PluginKey<FormulaIndex>('formulas');

/**
 * Occurrences are document state. A presentation can come and go without assigning new
 * identities or notifying the renderer. Only the final index is published to the host.
 * private-docs/rules/brace-rendering.md
 */
export class FormulaIndex {
  constructor(private readonly blocks: Sequence<Group>, private readonly nextId: number) {}

  /** Construct the initial index while reading the document, then replace just changed blocks. */
  static plugin(): Plugin<FormulaIndex> {
    return new Plugin({
      key,
      state: {
        init(_, state) {
          const reader = new Reader(1);
          const blocks = reader.read(state.doc, 0, state.doc.content.size);
          return new FormulaIndex(blocks, reader.nextId);
        },
        apply(tr, value, before) {
          // An input step can split or extend old marks until the parser corrects them.
          // Match openers only between the two complete readings of the field.
          const edit = Source.settlement(tr);
          if (!edit) return value;
          const original = Source.get(before).doc;
          const changed = windows(original, tr.doc, edit.ranges);
          const reader = new Reader(value.nextId);
          for (const window of changed) {
            textblocksBetween(original, window.from, window.to, (node, pos) => {
              reader.retain(node, value.blocks.atEditor(pos).unit, pos, edit.mapping);
            });
          }
          reader.relocate(tr.doc, changed);
          let blocks = value.blocks;
          for (const window of changed.reverse()) {
            const replacement = reader.read(tr.doc, window.start, window.end);
            blocks = blocks.replace(value.index(window.from), value.index(window.to), replacement);
          }
          return new FormulaIndex(blocks, reader.nextId);
        },
      },
    });
  }

  /** Access the field installed by the enabled extension. */
  static get(state: EditorState): FormulaIndex {
    const index = key.getState(state);
    if (!index) throw new RangeError('The document has no formula index');
    return index;
  }

  /** The textblock at a position, for the two independent view projections. */
  at(position: number): readonly FormulaRange[] {
    const block = this.blocks.atEditor(position);
    return block.editor === position ? block.unit.ranges : [];
  }

  /** The one complete sequence sent when a host starts observing this document. */
  initial(): KagamiMD.Formula.Splice[] {
    const insert: KagamiMD.Formula.Occurrence[] = [];
    this.blocks.between(0, this.blocks.length, block => {
      for (const range of block.ranges) insert.push(range.value);
    });
    return [{ index: 0, deleteCount: 0, insert }];
  }

  /** Walk just the two changed runs, skipping shared occurrences even within a single block. */
  changes(before: EditorState, after: EditorState, ranges: readonly Change[]): KagamiMD.Formula.Splice[] {
    const previous = FormulaIndex.get(before);
    const splices: KagamiMD.Formula.Splice[] = [];
    const old = new Map<KagamiMD.Formula.Occurrence, number>();
    const next: KagamiMD.Formula.Occurrence[] = [];
    let base = 0;
    for (const window of windows(before.doc, after.doc, ranges)) {
      const index = window.start === this.blocks.size ? this.blocks.length : this.blocks.atEditor(window.start).source;
      // Moving a field across plain text can leave the host sequence identical.
      // Combine adjacent occurrence runs without visiting the intervening text.
      if (index !== base + next.length) {
        appendSplices(splices, base, old, next);
        old.clear();
        next.length = 0;
        base = index;
      }
      previous.visit(window.from, window.to, value => old.set(value, old.size));
      this.visit(window.start, window.end, value => next.push(value));
    }
    appendSplices(splices, base, old, next);
    return splices;
  }

  /** The cut before a textblock or structural token, including the end of the file. */
  private index(pos: number): number {
    return pos === this.blocks.size ? this.blocks.count : this.blocks.atEditor(pos).index;
  }

  /** Visit only the textblocks intersecting a replacement, in document order. */
  private visit(from: number, to: number, visit: (value: KagamiMD.Formula.Occurrence) => void): void {
    const end = this.index(to);
    for (let i = this.index(from); i < end; i++) {
      for (const range of this.blocks.get(i).ranges) visit(range.value);
    }
  }
}

/** Only shared occurrences in increasing order can separate splices. A moved
 * occurrence already removed by a previous splice belongs to the next insertion. */
function appendSplices(
  splices: KagamiMD.Formula.Splice[],
  base: number,
  old: ReadonlyMap<KagamiMD.Formula.Occurrence, number>,
  next: readonly KagamiMD.Formula.Occurrence[],
): void {
  let from = 0;
  let start = 0;
  for (let i = 0; i <= next.length; i++) {
    const anchor = i === next.length ? old.size : old.get(next[i]!);
    if (anchor === undefined || anchor < from) continue;
    if (anchor !== from || i !== start)
      splices.push({ index: base + start, deleteCount: anchor - from, insert: next.slice(start, i) });
    from = anchor + 1;
    start = i + 1;
  }
}

/** A cut through a textblock takes the entire field. A cut between
 * fields leaves both intact, even inside a shared list or table. */
function cut(doc: Node, pos: number, side: -1 | 1): number {
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).isTextblock) return side < 0 ? $pos.before(depth) : $pos.after(depth);
  }
  return pos;
}

/** Join overlapping windows on either side of splits and joins. */
function windows(before: Node, after: Node, ranges: readonly Change[]): Change[] {
  const result: Change[] = [];
  for (const range of ranges) {
    const from = cut(before, range.from, -1);
    const to = cut(before, range.to, 1);
    const start = cut(after, range.start, -1);
    const end = cut(after, range.end, 1);
    const last = result.at(-1);
    if (last && (from <= last.to || start <= last.end)) {
      last.to = Math.max(last.to, to);
      last.end = Math.max(last.end, end);
    } else {
      result.push({ from, to, start, end });
    }
  }
  return result;
}

/** Read literal attributes already supplied by the parser. A surviving opener carries identity. */
class Reader {
  private readonly anchors = new Map<number, KagamiMD.Formula.Occurrence>();
  private readonly removed = new Map<Node, Group | null>();

  constructor(public nextId: number) {}

  /** The first surviving character of an opener identifies a single occurrence,
   * even when an edit narrows or widens the delimiter from the outside. */
  retain(node: Node, group: Group, pos: number, mapping: Mapping): void {
    if (!group.length) return;
    let survived = false;
    for (const range of group.ranges) {
      for (let offset = range.from; offset < range.openingEnd; offset++) {
        const mapped = mapping.mapResult(pos + offset, 1);
        if (mapped.deleted) continue;
        this.anchors.set(mapped.pos, range.value);
        survived = true;
        break;
      }
    }
    if (!survived && mapping.mapResult(pos, 1).deleted && mapping.mapResult(pos + node.nodeSize, -1).deleted) {
      this.removed.set(node, this.removed.has(node) ? null : group);
    }
  }

  /** A replace step can carry the very same immutable field to another place.
   * Only unambiguous pairs within this edit count. Copies get their own IDs. */
  relocate(doc: Node, changed: readonly Change[]): void {
    if (!this.removed.size) return;
    const inserted = new Map<Node, number | null>();
    for (const window of changed) {
      textblocksBetween(doc, window.start, window.end, (node, pos) => {
        if (this.removed.get(node)) inserted.set(node, inserted.has(node) ? null : pos);
      });
    }
    for (const [node, pos] of inserted) {
      if (pos === null) continue;
      for (const range of this.removed.get(node)!.ranges)
        this.anchors.set(pos + range.from, range.value);
    }
  }

  /** The gaps between textblocks consist of container edges and leaf nodes.
   * Each occupies one editor position and carries no host occurrences. */
  read(doc: Node, from: number, to: number): Sequence<Group> {
    const groups: Group[] = [];
    let at = from;
    textblocksBetween(doc, from, to, (node, pos) => {
      for (; at < pos; at++) groups.push(boundary);
      const ranges = this.collect(node, pos);
      groups.push({ size: node.nodeSize, length: ranges.length, ranges });
      at = pos + node.nodeSize;
    });
    for (; at < to; at++) groups.push(boundary);
    return Sequence.of(groups);
  }

  /** A source revision retains its id but produces a new immutable host value. */
  private occurrence(pos: number, openingEnd: number, type: 'inline' | 'block', source: string): KagamiMD.Formula.Occurrence {
    let old: KagamiMD.Formula.Occurrence | undefined;
    for (; pos < openingEnd && !old; pos++) old = this.anchors.get(pos);
    if (old?.type === type && old.source === source) return old;
    return Object.freeze({ id: old?.type === type ? old.id : this.nextId++, type, source });
  }

  /** Inline marks cover the braces, body and any line breaks. Group adjacent pieces once. */
  private collect(node: Node, pos: number): FormulaRange[] {
    const ranges: FormulaRange[] = [];
    const { nodes, marks } = node.type.schema;
    if (node.type === nodes.expressionBlock) {
      const value = this.occurrence(pos, pos + 1, 'block', node.textContent);
      ranges.push({ from: 0, to: node.nodeSize, openingEnd: 1, entry: 1, gaps: null, value });
    } else if (!node.type.spec.code) {
      for (const run of MarkRun.read(node, type => type === marks.inlineExpression)) {
        const { mark } = run;
        const from = 1 + run.from;
        const openingEnd = from + mark.attrs.openingSize;
        const entry = from + mark.attrs.bodyOffset;
        const value = this.occurrence(pos + from, pos + openingEnd, 'inline', mark.attrs.source);
        ranges.push({ from, to: 1 + run.to, openingEnd, entry, gaps: mark.attrs.bodyGaps, value });
      }
    }
    return ranges;
  }
}
