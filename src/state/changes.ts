/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, PluginKey, type Transaction } from 'prosemirror-state';
import { AddMarkStep, AddNodeMarkStep, AttrStep, Mapping, RemoveMarkStep, RemoveNodeMarkStep, ReplaceAroundStep, type Step, StepMap } from 'prosemirror-transform';

/** The root transaction and the settlement share the last published state.
 * Keep it on the transactions, never in a field that would retain the history. */
export const editStart = new PluginKey('edit-start');

/** A correction can follow a selection change with no document steps. In that
 * case its immediate predecessor was never shown to the view. */
export function startState(tr: Transaction, before: EditorState): EditorState {
  const root: Transaction = tr.getMeta('appendedTransaction') ?? tr;
  return root.getMeta(editStart) ?? before;
}

/** A range an edit changed: `from` to `to` in the document before it, `start` to `end` after it. */
export interface Change {
  from: number;
  to: number;
  start: number;
  end: number;
}

/** One edit's changed ranges and the position maps between the same two documents.
 * These are snapshots, even if the transaction later takes more steps. */
export interface Changes {
  readonly ranges: readonly Change[];
  /** Content retained by a replacement, available to readers that depend on its surroundings. */
  readonly gaps: readonly Change[];
  readonly mapping: Mapping;
  readonly inverse: Mapping;
  /** Map from the document after `step` original steps, including the final document. */
  mappingFrom(step: number): Mapping;
}

/**
 * The nonempty maps of a mapping or a suffix of it. A correction keeps adding steps while
 * it visits fields. Each lookup takes in only the steps added since the last lookup.
 */
export class PositionMaps {
  private readonly moved = new Mapping();
  /** The number of nonempty maps before each step, including the boundary after the last. */
  readonly offsets = [0];

  constructor(private readonly source: Mapping, private readonly start = source.from) {}

  /** This mapping grows on each lookup that sees new steps in the source. */
  get current(): Mapping {
    for (let i = this.start + this.offsets.length - 1; i < this.source.to; i++) {
      const map = this.source.maps[i]!;
      if (map !== StepMap.empty) {
        const pair = this.source.getMirror(i);
        // Only the later member of a pair links back, and only within this slice.
        const mirror = pair !== undefined && pair >= this.start && pair < i ? this.offsets[pair - this.start] : undefined;
        this.moved.appendMap(map, mirror);
      }
      this.offsets.push(this.moved.maps.length);
    }
    return this.moved;
  }
}

/**
 * The ranges an edit changed, found from its steps, in file order, with those that overlap or
 * touch on either side merged. A step's map names the content it replaced, even if the replacement
 * has the same size. Mark and attribute steps have empty maps and name their ranges themselves. Any other
 * step that maps nothing changed nothing but the document's own attributes, which the sweep
 * compares itself.
 *
 * Each range is carried back to the document before the edit and forward to the one after it
 * through the maps that move positions only: an empty map moves nothing, so a run of mark steps
 * costs nothing to cross.
 *
 * @param steps The edit's steps.
 * @param mapping The edit's mapping: `mapping.maps[mapping.from + i]` is the map of `steps[i]`.
 * It may be a slice of a longer mapping, and mirrored maps (as a rebased step and its inverse)
 * keep their pairing when the empty maps are left out.
 */
export function changedRanges(steps: readonly Step[], mapping: Mapping): Changes {
  const positions = new PositionMaps(mapping);
  const moved = positions.current;
  const at = positions.offsets;
  const inverse = moved.invert();
  const found: Change[] = [];
  const gaps: Change[] = [];
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const back = inverse.slice(moved.maps.length - at[index]!);
    const forward = moved.slice(at[index + 1]!);
    if (step instanceof ReplaceAroundStep && step.gapFrom < step.gapTo) {
      const start = step.from + step.insert;
      gaps.push({
        from: back.map(step.gapFrom, 1),
        to: back.map(step.gapTo, -1),
        start: forward.map(start, 1),
        end: forward.map(start + step.gapTo - step.gapFrom, -1),
      });
    }
    // A range in the documents just before and just after this step, carried to the edit's ends.
    const add = (from: number, to: number, start: number, end: number) => found.push({ from: back.map(from, -1), to: back.map(to, 1), start: forward.map(start, -1), end: forward.map(end, 1) });
    let mapped = false;
    mapping.maps[mapping.from + index]!.forEach((from, to, start, end) => {
      mapped = true;
      add(from, to, start, end);
    });
    if (mapped) continue;
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) add(step.from, step.to, step.from, step.to);
    else if (step instanceof AttrStep || step instanceof AddNodeMarkStep || step instanceof RemoveNodeMarkStep)
      add(step.pos, step.pos + 1, step.pos, step.pos + 1);
  }
  found.sort((a, b) => a.from - b.from || a.start - b.start);
  const merged: Change[] = [];
  for (const change of found) {
    const last = merged.at(-1);
    if (last && (change.from <= last.to || change.start <= last.end)) {
      last.to = Math.max(last.to, change.to);
      last.start = Math.min(last.start, change.start);
      last.end = Math.max(last.end, change.end);
    } else {
      merged.push({ ...change });
    }
  }
  return { ranges: merged, gaps, mapping: moved, inverse, mappingFrom: step => moved.slice(at[step]!) };
}

/** The ranges a batch of transactions changed, in the document before the first and after the last. */
export function transactionChangedRanges(transactions: readonly Transaction[]): Changes {
  if (transactions.length === 1) {
    const tr = transactions[0]!;
    return changedRanges(tr.steps, tr.mapping);
  }
  const mapping = new Mapping();
  for (const transaction of transactions) mapping.appendMapping(transaction.mapping);
  return changedRanges(transactions.flatMap(tr => tr.steps), mapping);
}

/** Textblocks own their inline syntax. Descend only through containers
 * intersecting the requested range, stopping before their inline children. */
export function textblocksBetween(doc: Node, from: number, to: number, visit: (node: Node, pos: number) => void): void {
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    visit(node, pos);
    return false;
  });
}
