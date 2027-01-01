/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Mark, MarkType, Node, ResolvedPos } from 'prosemirror-model';

/** One continuous extent of an inline mark, in offsets into its field. */
export class MarkRun {
  /** The first child index lets readers visit only this run, even late in a long field. */
  private constructor(
    private readonly field: Node,
    readonly mark: Mark,
    private readonly index: number,
    readonly from: number,
    private end: number,
  ) {}

  /** The opening piece can be shorter than the entire marked run. */
  get first(): Node { return this.field.child(this.index); }

  /** The exclusive end in field offsets. */
  get to(): number { return this.end; }

  /** Read in opening order. A slot distinguishes overlapping or adjacent marks of
   * one type. After a gap the same slot starts another run, even for equal marks. */
  static read(field: Node, include: (type: MarkType, piece: Node) => boolean): MarkRun[] {
    const last = new Map<MarkType, MarkRun[]>();
    const runs: MarkRun[] = [];
    field.forEach((piece, from, index) => {
      const to = from + piece.nodeSize;
      for (const mark of piece.marks) {
        if (!include(mark.type, piece)) continue;
        let typed = last.get(mark.type);
        if (!typed) {
          typed = [];
          last.set(mark.type, typed);
        }
        const slot = mark.attrs.occurrence ?? 0;
        const previous = typed[slot];
        if (previous && previous.to === from && previous.mark.eq(mark)) previous.end = to;
        else {
          const run = new MarkRun(field, mark, index, from, to);
          typed[slot] = run;
          runs.push(run);
        }
      }
    });
    return runs;
  }

  /** Drop contained runs. For marks opening together, schema rank does not imply nesting. */
  static outer(field: Node, include: (type: MarkType, piece: Node) => boolean): MarkRun[] {
    const result: MarkRun[] = [];
    for (const run of MarkRun.read(field, include)) {
      const previous = result.at(-1);
      if (previous && run.to <= previous.to) continue;
      if (previous && run.from === previous.from) result.pop();
      result.push(run);
    }
    return result;
  }

  /** Expand a mark on the piece after a pointer hit without reading other runs. */
  static at(position: ResolvedPos, mark: Mark): MarkRun {
    const field = position.parent;
    let first = position.index();
    let from = position.parentOffset - position.textOffset;
    let to = from + field.child(first).nodeSize;
    for (let i = first + 1; i < field.childCount && mark.isInSet(field.child(i).marks); i++) to += field.child(i).nodeSize;
    while (first && mark.isInSet(field.child(first - 1).marks)) from -= field.child(--first).nodeSize;
    return new MarkRun(field, mark, first, from, to);
  }

  /** Visit this mark's pieces with their field-relative offsets. */
  forEach(visit: (piece: Node, offset: number) => void): void {
    let offset = this.from;
    for (let index = this.index; offset < this.to; index++) {
      const piece = this.field.child(index);
      visit(piece, offset);
      offset += piece.nodeSize;
    }
  }
}
