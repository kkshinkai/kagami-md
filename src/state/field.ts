/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type Fragment, Mark, type MarkType, type Node, type ResolvedPos } from 'prosemirror-model';
import { type Selection, TextSelection, type Transaction } from 'prosemirror-state';
import type { Mapping } from 'prosemirror-transform';
import { fieldOptions, fieldSource } from '../parse/field.js';
import { parseContent, parseYAMLReference } from '../parse/parse.js';
import { type Frontier, type Parser, type ReferenceLabels, type YAMLScalarSyntax } from '../syntax/index.js';
import { BindingState } from './bindings.js';

/** A source range and the marks and atom width assigned by its reading. */
interface FieldPiece {
  readonly from: number;
  readonly to: number;
  readonly lineEnding: boolean;
  readonly marks: readonly Mark[];
}

/** Desired mark set over a half-open offset interval relative to the field's content start. */
interface TargetMarks {
  readonly from: number;
  readonly to: number;
  readonly marks: readonly Mark[];
}

/** Half-open field-relative interval for a single coalesced mark addition or removal. */
interface MarkSpan {
  from: number;
  to: number;
  readonly mark: Mark;
}

/**
 * Whether `current` and `target` carry the exact same ordered sequence of marks of `type`.
 * ProseMirror orders distinct `MarkType`s by schema rank, but preserves `addMark` application
 * order among stacked marks of the same `MarkType` (such as nested `*` and `_` emphasis marks
 * carrying distinct `occurrence` attributes).
 */
function sameMarkTypeSequence(current: readonly Mark[], target: readonly Mark[], type: MarkType): boolean {
  let targetIndex = 0;
  for (let currentIndex = 0; currentIndex < current.length; currentIndex++) {
    const currentMark = current[currentIndex]!;
    if (currentMark.type !== type) continue;
    while (targetIndex < target.length && target[targetIndex]!.type !== type) targetIndex++;
    if (targetIndex >= target.length || !currentMark.eq(target[targetIndex]!)) return false;
    targetIndex++;
  }
  while (targetIndex < target.length) {
    if (target[targetIndex]!.type === type) return false;
    targetIndex++;
  }
  return true;
}

/**
 * Mark removals or additions over field-relative intervals, coalescing a span with the next one
 * for the same mark when they touch. The spans of one mark type are appended in increasing
 * position, so only the last span of a type can be extended; a different mark of the same type
 * after it must stay between them, because ProseMirror keeps the order in which marks of one
 * type are added.
 */
class MarkSpans {
  readonly spans: MarkSpan[] = [];
  /** The index in `spans` of the last span of each mark type. */
  private readonly last = new Map<MarkType, number>();

  append(from: number, to: number, mark: Mark): void {
    const index = this.last.get(mark.type);
    const previous = index === undefined ? undefined : this.spans[index]!;
    if (previous && previous.to === from && previous.mark.eq(mark)) {
      previous.to = to;
      return;
    }
    this.last.set(mark.type, this.spans.push({ from, to, mark }) - 1);
  }
}

/** Partition `[0, size)` into contiguous mark intervals in the post-layout field coordinates. */
function targetMarkRanges(pieces: readonly FieldPiece[], size: number, mapping: Mapping | null, base: number): TargetMarks[] {
  const targets: TargetMarks[] = [];
  let cursor = 0;
  for (const piece of pieces) {
    const pieceFrom = mapping ? mapping.map(base + piece.from, 1) - base : piece.from;
    const pieceTo = mapping ? mapping.map(base + piece.to, -1) - base : piece.to;
    if (pieceFrom > cursor) targets.push({ from: cursor, to: pieceFrom, marks: Mark.none });
    if (pieceTo > pieceFrom) {
      targets.push({ from: pieceFrom, to: pieceTo, marks: piece.marks });
      cursor = pieceTo;
    }
  }
  if (cursor < size) targets.push({ from: cursor, to: size, marks: Mark.none });
  return targets;
}

/** Emit only the mark removals and additions needed to bring `after`'s children to `targets`. */
function syncMarks(tr: Transaction, base: number, after: Node, targets: readonly TargetMarks[]): void {
  const removals = new MarkSpans();
  const additions = new MarkSpans();
  let childIndex = 0;
  let childStart = 0;
  let targetIndex = 0;
  while (childIndex < after.childCount && targetIndex < targets.length) {
    const child = after.child(childIndex);
    const childEnd = childStart + child.nodeSize;
    const target = targets[targetIndex]!;
    const segmentFrom = Math.max(childStart, target.from);
    const segmentTo = Math.min(childEnd, target.to);
    if (segmentTo > segmentFrom && !Mark.sameSet(child.marks, target.marks)) {
      for (const oldMark of child.marks) {
        if (!sameMarkTypeSequence(child.marks, target.marks, oldMark.type)) {
          removals.append(segmentFrom, segmentTo, oldMark);
        }
      }
      for (const newMark of target.marks) {
        if (!sameMarkTypeSequence(child.marks, target.marks, newMark.type)) {
          additions.append(segmentFrom, segmentTo, newMark);
        }
      }
    }
    if (childEnd <= target.to) {
      childStart = childEnd;
      childIndex++;
    }
    if (target.to <= childEnd) {
      targetIndex++;
    }
  }
  for (const span of removals.spans) tr.removeMark(base + span.from, base + span.to, span.mark);
  for (const span of additions.spans) tr.addMark(base + span.from, base + span.to, span.mark);
}

/** Only marks can change when reading an edited YAML value. Its decoded text stays intact. */
export function setYAMLReference(tr: Transaction, position: number, field: Node, reference: YAMLScalarSyntax.Reference | null): void {
  const base = position + 1;
  if (!reference) {
    if (field.childCount > 1 || field.firstChild?.marks.length) tr.removeMark(base, base + field.content.size);
    return;
  }
  const content = parseYAMLReference(reference, field.textContent, tr.doc.type.schema);
  if (field.content.eq(content)) return;
  const targets: TargetMarks[] = [];
  content.forEach((node, from) => targets.push({ from, to: from + node.nodeSize, marks: node.marks }));
  syncMarks(tr, base, field, targets);
}

/** sourceStart maps a retained source suffix into the current phrasing after a prefix is consumed. */
export function setContent(tr: Transaction, position: number, frontier: Frontier, text: string, references: ReferenceLabels, sourceStart = 0): void {
  const field = tr.doc.nodeAt(position);
  if (!field) throw new RangeError('Missing phrasing');
  const content = parseContent(frontier, text, tr.doc.type.schema);
  if (!field.content.eq(content)) syncContent(tr, position, field, classify(frontier, content, sourceStart));
  // A later reshape can retain the node produced by these steps.
  BindingState.record(tr, position, references);
}

/** Apply the line repairs and marks of a parsed field before recording its reading. */
function syncContent(tr: Transaction, position: number, field: Node, pieces: readonly FieldPiece[]): void {
  const start = tr.steps.length;
  const lineEnding = tr.doc.type.schema.nodes.lineEnding;
  // Interior gaps in the frontier are layout, such as continuation indentation. They must
  // leave the field when its reading does; opening and terminal edges keep their own rules.
  for (let index = pieces.length - 1; index >= 0; index--) {
    const piece = pieces[index]!;
    if (piece.lineEnding && field.nodeAt(piece.from)?.type !== lineEnding) {
      tr.replaceWith(position + 1 + piece.from, position + 1 + piece.to, tr.doc.type.schema.nodes.lineEnding.create());
    }
    const previous = pieces[index - 1];
    if (previous && previous.to < piece.from) {
      tr.insertText('', position + 1 + previous.to, position + 1 + piece.from);
    }
  }
  const base = position + 1;
  const after = tr.doc.nodeAt(position)!;
  const mapping = tr.steps.length === start ? null : tr.mapping.slice(start);
  const targets = targetMarkRanges(pieces, after.content.size, mapping, base);
  syncMarks(tr, base, after, targets);
}

/** Pair the frontier's source coordinates with the converted fragment's marks. */
function classify(frontier: Frontier, content: Fragment, sourceStart: number): FieldPiece[] {
  const pieces: FieldPiece[] = [];
  let offset = 0;
  let index = 0;
  let childStart = 0;
  for (const piece of frontier) {
    while (index < content.childCount && childStart + content.child(index).nodeSize <= offset) {
      childStart += content.child(index).nodeSize;
      index++;
    }
    const tail = piece.nodes.at(-1);
    const lineEnding = tail?.type === 'lineEnding' || tail?.type === 'softLineBreak';
    pieces.push({ from: piece.start - sourceStart, to: piece.end - sourceStart, lineEnding, marks: content.maybeChild(index)?.marks ?? [] });
    offset += lineEnding ? 1 : piece.end - piece.start;
  }
  return pieces;
}

/** Insert the reader's line repairs before a field is classified. */
export function normalizeLines(tr: Transaction, position: number, node: Node, parser: Parser): void {
  const at = tr.doc.resolve(position + 1);
  const parent = at.depth > 1 ? at.node(-1) : null;
  const options = fieldOptions(node, parent, at.index(-1));
  const repairs = parser.repairPhrasing(fieldSource(node), options.phrasing);
  for (let index = repairs.length - 1; index >= 0; index--) {
    const repair = repairs[index]!;
    tr.insertText(repair.insert, position + 1 + repair.start, position + 1 + repair.end);
  }
}

/** Whether the caret is still editing the final line whose syntax is pending. */
export function activePending(selection: Selection, position: number, text: string): boolean {
  if (!(selection instanceof TextSelection) || !selection.$head.depth) return false;
  return selection.$head.before() === position && selection.head - position - 1 >= text.lastIndexOf('\n') + 1;
}

/** Whether a selection left the previous caret's line after the changes were mapped. */
export function leftLine(before: ResolvedPos, selection: Selection, mapping: Mapping): boolean {
  if (!(selection instanceof TextSelection) || !selection.$head.depth) return true;
  if (mapping.map(before.before(), 1) !== selection.$head.before()) return true;
  const text = fieldSource(before.parent);
  const start = text.lastIndexOf('\n', before.parentOffset - 1) + 1;
  const newline = text.indexOf('\n', before.parentOffset);
  const end = newline < 0 ? text.length : newline;
  return selection.head < mapping.map(before.start() + start, -1) ||
    selection.head > mapping.map(before.start() + end, 1);
}
