/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Mapping } from 'prosemirror-transform';

/**
 * The transactions applied since an index was built, newest first. Each entry holds one
 * transaction's nonempty maps, and `steps` counts those maps up to and including it. An anchor
 * records the `steps` of the journal it was placed in, so it is mapped only through the
 * entries that came after it. States share their common past, so a transaction whose state
 * is discarded leaves the journal of every other state as it was.
 */
export class Journal {
  constructor(readonly previous: Journal | null, readonly mapping: Mapping, readonly steps: number) {}

  /** Append the position mapping captured by changedRanges, independent of later steps. */
  append(mapping: Mapping): Journal {
    return new Journal(this, mapping, this.steps + mapping.to - mapping.from);
  }

  /** The entries an anchor placed at `steps` has not been mapped through, oldest first. */
  after(steps: number): Journal[] {
    const entries: Journal[] = [];
    for (let entry: Journal | null = this; entry && entry.steps > steps; entry = entry.previous) entries.push(entry);
    return entries.reverse();
  }
}

/** A position in the document of the journal that had `steps` steps, in a list ordered newest first. */
interface Anchor {
  readonly position: number;
  readonly steps: number;
  readonly next: Anchor | null;
}

/**
 * One label's live occurrences in a table, and anchors that locate them. Every live one has
 * an anchor; `length - count` anchors belong to occurrences that have since been removed.
 */
interface LabelEntry {
  readonly count: number;
  readonly anchors: Anchor | null;
  readonly length: number;
}

/** A label's net count change in one transaction, and the positions of the occurrences it added. */
interface LabelDelta {
  count: number;
  readonly positions: number[];
}

/** Count changes and new positions for the labels of one table, gathered over one transaction. */
export class LabelDeltas {
  readonly labels = new Map<string, LabelDelta>();

  /** An occurrence of `label` now starts at `position` in the transaction's document. */
  add(label: string, position: number): void {
    const delta = this.delta(label);
    delta.count++;
    delta.positions.push(position);
  }

  /** An occurrence of `label` is gone. Its anchor stays in the table until it is located again. */
  remove(label: string): void {
    this.delta(label).count--;
  }

  private delta(label: string): LabelDelta {
    let delta = this.labels.get(label);
    if (!delta) {
      delta = { count: 0, positions: [] };
      this.labels.set(label, delta);
    }
    return delta;
  }
}

/**
 * The occurrences of the labels in one namespace: link definitions, footnote definitions, or
 * the fields that asked about either kind of label. It counts the live ones exactly. Positions
 * are anchors that are mapped only when a label is located, so a transaction pays nothing for
 * the labels it does not touch.
 */
export class LabelTable {
  static readonly empty = new LabelTable(new Map(), 0, 0);

  constructor(
    readonly entries: ReadonlyMap<string, LabelEntry>,
    /** Live occurrences of every label. */
    readonly live: number,
    /** Anchors of occurrences that have been removed. */
    readonly dead: number,
  ) {}

  /** The number of live occurrences of `label`. */
  count(label: string): number {
    return this.entries.get(label)?.count ?? 0;
  }

  /** Apply one transaction's deltas, anchoring added occurrences at `steps`. */
  adjust(deltas: LabelDeltas, steps: number): LabelTable {
    if (!deltas.labels.size) return this;
    const entries = new Map(this.entries);
    let live = this.live;
    let dead = this.dead;
    for (const [label, delta] of deltas.labels) {
      const previous = entries.get(label);
      const count = (previous?.count ?? 0) + delta.count;
      const previousDead = previous ? previous.length - previous.count : 0;
      live += delta.count;
      if (!count) {
        // With no live occurrence left, every anchor of the label is dead and is dropped with it.
        dead -= previousDead;
        entries.delete(label);
        continue;
      }
      let anchors = previous?.anchors ?? null;
      for (const position of delta.positions) anchors = { position, steps, next: anchors };
      const length = (previous?.length ?? 0) + delta.positions.length;
      dead += length - count - previousDead;
      entries.set(label, { count, anchors, length });
    }
    return new LabelTable(entries, live, dead);
  }

  /**
   * The positions in `journal`'s document of `label`'s live occurrences, in no particular order.
   * `live` tells whether a mapped anchor still marks an occurrence of the label: a removed
   * occurrence's anchor can survive mapping, and an occurrence that moved has two anchors.
   */
  find(label: string, journal: Journal, live: (position: number) => boolean): number[] {
    const entry = this.entries.get(label);
    if (!entry) return [];
    const anchors: Anchor[] = [];
    for (let anchor = entry.anchors; anchor; anchor = anchor.next) anchors.push(anchor);
    const journalEntries = journal.after(anchors.at(-1)!.steps);
    const positions: number[] = [];
    const found = new Set<number>();
    // Anchors run from newest to oldest, so each one is mapped through a longer suffix.
    let start = journalEntries.length;
    for (const anchor of anchors) {
      while (start > 0 && journalEntries[start - 1]!.steps > anchor.steps) start--;
      const position = mapAnchor(anchor.position, journalEntries, start);
      if (position === null || found.has(position) || !live(position)) continue;
      found.add(position);
      positions.push(position);
    }
    return positions;
  }

  /**
   * Find `labels` and keep only their live anchors, placed at `journal`, so that the next
   * search for them maps nothing. Returns the table and each label's positions.
   */
  locate(labels: Iterable<string>, journal: Journal, live: (label: string, position: number) => boolean): LabelTable.Located {
    const positions = new Map<string, number[]>();
    let entries: Map<string, LabelEntry> | null = null;
    let dead = this.dead;
    for (const label of labels) {
      const entry = this.entries.get(label);
      if (!entry) continue;
      const found = this.find(label, journal, position => live(label, position));
      positions.set(label, found);
      let anchors: Anchor | null = null;
      for (const position of found) anchors = { position, steps: journal.steps, next: anchors };
      entries ??= new Map(this.entries);
      entries.set(label, { count: entry.count, anchors, length: found.length });
      dead += found.length - entry.length;
    }
    const table = entries ? new LabelTable(entries, this.live, dead) : this;
    return { table, positions };
  }
}

export namespace LabelTable {
  /** A table whose located labels have fresh anchors, and those labels' positions. */
  export interface Located {
    readonly table: LabelTable;
    readonly positions: ReadonlyMap<string, readonly number[]>;
  }
}

/**
 * Map an anchor through `entries` from `start`, or return null when the token after it was
 * deleted. This is how ProseMirror maps a widget decoration, which keeps the anchors in the
 * index in step with the decorations they mirror.
 */
function mapAnchor(position: number, entries: readonly Journal[], start: number): number | null {
  let mapped = position;
  for (let index = start; index < entries.length; index++) {
    const result = entries[index]!.mapping.mapResult(mapped, 1);
    if (result.deleted) return null;
    mapped = result.pos;
  }
  return mapped;
}

/** Changes to an index gathered over one transaction, applied together by `LabelIndex.update`. */
export class LabelChanges {
  readonly definitions = new LabelDeltas();
  readonly footnotes = new LabelDeltas();
  readonly definitionDependents = new LabelDeltas();
  readonly footnoteDependents = new LabelDeltas();
  /** The net change in the number of recorded fields, including fields that asked about no label. */
  fields = 0;
}

/**
 * The definitions and footnote definitions of a document, and the fields that asked about
 * their labels, indexed by label (`private-docs/rules/reference-readings.md`).
 *
 * Anchors cost nothing to keep while their labels go untouched; locating a label maps its
 * anchors through the journal. The journal and the anchors of removed occurrences are waste,
 * and once they outweigh what the index holds, the index is built again from the mapped
 * decoration sets it mirrors. Each step and each removal is thus paid for a constant number
 * of times, and the waste never exceeds the size of the index.
 */
export class LabelIndex {
  static readonly empty = new LabelIndex(
    new Journal(null, new Mapping(), 0),
    LabelTable.empty,
    LabelTable.empty,
    LabelTable.empty,
    LabelTable.empty,
    0,
  );

  constructor(
    readonly journal: Journal,
    /** Link reference definitions, by identifier. */
    readonly definitions: LabelTable,
    /** Footnote definitions, by identifier. Only their count is ever read. */
    readonly footnotes: LabelTable,
    /** Fields that asked about a link definition label. */
    readonly definitionDependents: LabelTable,
    /** Fields that asked about a footnote label. */
    readonly footnoteDependents: LabelTable,
    /** Recorded fields, each of which a rebuild visits whether or not it asked about a label. */
    readonly fields: number,
  ) {}

  /** Whether the journal and dead anchors outweigh the cost of building the index again. */
  get wasteful(): boolean {
    const dead = this.definitions.dead + this.footnotes.dead + this.definitionDependents.dead +
      this.footnoteDependents.dead;
    const size = this.definitions.live + this.footnotes.live + this.definitionDependents.live +
      this.footnoteDependents.live + this.fields;
    return this.journal.steps + dead > size;
  }

  /**
   * Apply one transaction's changes. `mapping` is the transaction's mapping, or null when it
   * moved no position. Added occurrences are anchored in the document after the transaction.
   */
  update(mapping: Mapping | null, changes: LabelChanges): LabelIndex {
    const journal = mapping ? this.journal.append(mapping) : this.journal;
    return new LabelIndex(
      journal,
      this.definitions.adjust(changes.definitions, journal.steps),
      this.footnotes.adjust(changes.footnotes, journal.steps),
      this.definitionDependents.adjust(changes.definitionDependents, journal.steps),
      this.footnoteDependents.adjust(changes.footnoteDependents, journal.steps),
      this.fields + changes.fields,
    );
  }

  /** Replace the link definition table with one whose located labels have fresh anchors. */
  withDefinitions(definitions: LabelTable): LabelIndex {
    return new LabelIndex(this.journal, definitions, this.footnotes, this.definitionDependents, this.footnoteDependents, this.fields);
  }

  /** Replace the dependent tables with ones whose located labels have fresh anchors. */
  withDependents(definitionDependents: LabelTable, footnoteDependents: LabelTable): LabelIndex {
    return new LabelIndex(this.journal, this.definitions, this.footnotes, definitionDependents, footnoteDependents, this.fields);
  }
}
