/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, type EditorStateConfig, Plugin, PluginKey, Transaction } from 'prosemirror-state';
import { ReplaceAroundStep, type Transform } from 'prosemirror-transform';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { BindingLabels, BindingSet } from '../parse/bindings.js';
import { readField } from '../parse/field.js';
import { type Bindings, type Parser, ReferenceLabels } from '../syntax/index.js';
import { type Change, changedRanges, type Changes } from './changes.js';
import { LabelChanges, type LabelDeltas, LabelIndex, type LabelTable } from './labelindex.js';
import { getParser } from './parser.js';

const bindingsKey = new PluginKey<BindingState>('bindings');

/** A field and its reading in the document after `step` steps. */
interface FieldReading {
  readonly position: number;
  readonly node: Node;
  readonly step: number;
  readonly spec: FieldSpec;
}

/** The label of a link reference definition or a footnote definition, anchored at its node. */
interface DefinitionSpec {
  readonly kind: 'definition' | 'footnote';
  readonly identifier: string;
}

/** A field's recorded reading, anchored at its textblock: the labels it asked about, and whether it read as blocks. */
interface FieldSpec {
  readonly references: ReferenceLabels;
  readonly blockReading: boolean;
}

/** The definition anchors after one transaction, with the anchors it removed and added. */
interface OccurrenceUpdate {
  readonly occurrences: DecorationSet;
  readonly removed: readonly DefinitionSpec[];
  readonly added: readonly Decoration[];
  /** Labels whose first definition must be found again: every label a changed range touched. */
  readonly touched: BindingLabels;
}

/** The field anchors after one transaction, with the anchors it removed and added. */
interface FieldUpdate {
  readonly fields: DecorationSet;
  readonly removed: readonly FieldSpec[];
  readonly added: readonly Decoration[];
}

/** The document's bindings after one transaction, and the labels whose binding changed. */
interface BindingUpdate {
  readonly index: LabelIndex;
  readonly definitions: ReadonlyMap<string, Bindings.Definition>;
  readonly footnotes: ReadonlySet<string>;
  readonly changed: BindingLabels;
}

/**
 * The document's definitions and the fields that asked about their labels. Two decoration sets
 * carry the positions through transactions, one anchor at the start of each definition and of
 * each recorded field; `index` finds them by label.
 */
export class BindingState extends BindingSet {
  constructor(
    readonly occurrences: DecorationSet,
    readonly fields: DecorationSet,
    readonly index: LabelIndex,
    definitions: ReadonlyMap<string, Bindings.Definition>,
    footnotes: ReadonlySet<string>,
  ) { super(definitions, footnotes); }

  /** Initialization owns the whole document; subsequent updates own only changed ranges. */
  static create(doc: Node, parser: Parser, readings?: ReadonlyMap<Node, ReferenceLabels>): BindingState {
    const occurrences: Decoration[] = [];
    const definitions = new Map<string, Bindings.Definition>();
    const footnotes = new Set<string>();
    doc.descendants((node, position) => {
      const spec = definitionSpec(node);
      if (spec?.identifier) {
        occurrences.push(anchor(position, spec));
        switch (spec.kind) {
          case 'definition':
            if (!definitions.has(spec.identifier)) definitions.set(spec.identifier, definitionMeaning(node));
            break;
          case 'footnote':
            footnotes.add(spec.identifier);
            break;
          default: {
            const exhaustive: never = spec.kind;
            throw new Error(`Unknown definition kind: ${exhaustive}`);
          }
        }
      }
      return !node.isTextblock;
    });
    const bindings = new BindingSet(definitions, footnotes);
    const fields: Decoration[] = [];
    doc.descendants((node, position) => {
      if (!node.type.isInGroup('field')) return !node.isTextblock;
      // A native document without a file has no parser readings yet.
      const reading = readings ? null : readField(doc.resolve(position + 1), parser, bindings);
      const spec: FieldSpec = {
        references: reading?.references ?? readings?.get(node) ?? new ReferenceLabels(),
        blockReading: reading?.kind === 'blocks',
      };
      if (recorded(spec)) fields.push(anchor(position, spec));
      return false;
    });
    const occurrenceSet = DecorationSet.create(doc, occurrences);
    const fieldSet = DecorationSet.create(doc, fields);
    return new BindingState(occurrenceSet, fieldSet, buildIndex(occurrenceSet, fieldSet), definitions, footnotes);
  }

  /** The labels the field starting at `position` asked about when it was last read. */
  references(position: number): ReferenceLabels {
    return fieldAt(this.fields, position)?.references ?? new ReferenceLabels();
  }

  /** A native paragraph can arrive with source already read as blocks, without pending marks. */
  blockReading(position: number): boolean {
    return fieldAt(this.fields, position)?.blockReading ?? false;
  }

  /** The start positions of the fields that asked about any of `labels`. */
  affected(labels: BindingLabels): Set<number> {
    const positions = new Set<number>();
    const { journal, definitionDependents, footnoteDependents } = this.index;
    for (const label of labels.definitions) {
      const live = (position: number) => this.references(position).definitions.has(label);
      for (const position of definitionDependents.find(label, journal, live)) positions.add(position);
    }
    for (const label of labels.footnotes) {
      const live = (position: number) => this.references(position).footnotes.has(label);
      for (const position of footnoteDependents.find(label, journal, live)) positions.add(position);
    }
    return positions;
  }

  /** Map the anchors through `tr`, read the anchors in its changed ranges again, and update the bindings they touched. */
  apply(tr: Transaction): BindingState {
    const recordedReadings: readonly FieldReading[] = tr.getMeta(bindingsKey) ?? [];
    if (!tr.docChanged && !recordedReadings.length) return this;
    const changes = changedRanges(tr.steps, tr.mapping);
    const occurrenceUpdate = updateOccurrences(this.occurrences, tr.doc, changes);
    const fieldUpdate = updateFields(this.fields, tr, changes, recordedReadings);
    const mapping = changes.mapping.maps.length ? changes.mapping : null;
    let index = this.index.update(mapping, labelChanges(occurrenceUpdate, fieldUpdate));
    if (index.wasteful) index = buildIndex(occurrenceUpdate.occurrences, fieldUpdate.fields);
    const bindings = readBindings(this, index, tr.doc, occurrenceUpdate.touched);
    index = locateDependents(bindings.index, fieldUpdate.fields, bindings.changed);
    return new BindingState(occurrenceUpdate.occurrences, fieldUpdate.fields, index, bindings.definitions, bindings.footnotes);
  }
}

export namespace BindingState {
  export interface Config extends EditorStateConfig {
    readonly readings?: ReadonlyMap<Node, ReferenceLabels>;
  }

  /** Keep definitions and the fields that consulted them in native mapped sets. */
  export function plugin(): Plugin<BindingState> {
    return new Plugin({
      key: bindingsKey,
      state: {
        init: (config, state) => BindingState.create(state.doc, getParser(state), (config as BindingState.Config).readings),
        apply: (tr, value) => value.apply(tr),
      },
    });
  }

  /** Record parser output even when its frontier did not need a document step. */
  export function record(tr: Transform, position: number, references: ReferenceLabels, blockReading = false): void {
    if (!(tr instanceof Transaction)) return;
    let readings: FieldReading[] | undefined = tr.getMeta(bindingsKey);
    if (!readings) {
      readings = [];
      tr.setMeta(bindingsKey, readings);
    }
    readings.push({
      position,
      node: tr.doc.nodeAt(position)!,
      step: tr.steps.length,
      spec: { references, blockReading },
    });
  }

  /** Read the binding state of `state`. */
  export function get(state: EditorState): BindingState {
    const value = bindingsKey.getState(state);
    if (!value) throw new RangeError('The state has no bindings');
    return value;
  }

  /** Read changes to definitions from their changed ranges, before correction is dispatched. */
  export function after(before: BindingState, tr: Transaction): BindingState {
    return before.apply(tr);
  }
}

/** Anchors live in plugin state and are never drawn. */
function undrawn(): never {
  throw new Error('A binding anchor is not drawn');
}

/**
 * An anchor at the start of the node at `position`. It is a widget decoration, a point that
 * ProseMirror drops when the token after it is deleted, so it follows the node's opening token.
 */
function anchor(position: number, spec: DefinitionSpec | FieldSpec): Decoration {
  return Decoration.widget(position, undrawn, spec);
}

/** The anchor at `position` in `set`, if there is one. */
function anchorAt(set: DecorationSet, position: number): Decoration | undefined {
  return set.find(position, position)[0];
}

/** The recorded reading of the field starting at `position`, if there is one. */
function fieldAt(fields: DecorationSet, position: number): FieldSpec | undefined {
  return anchorAt(fields, position)?.spec;
}

/** The label of a definition node, or null for any other node. */
function definitionSpec(node: Node): DefinitionSpec | null {
  const types = node.type.schema.nodes;
  if (node.type === types.linkReferenceDefinition) return { kind: 'definition', identifier: node.attrs.identifier };
  if (node.type === types.footnoteDefinition) return { kind: 'footnote', identifier: node.attrs.identifier };
  return null;
}

/** A link reference definition's meaning, read from its node. */
function definitionMeaning(node: Node): Bindings.Definition {
  return { destination: node.attrs.destination, title: node.attrs.title };
}

/** Whether a field's reading has anything to record. */
function recorded(spec: FieldSpec): boolean {
  return spec.blockReading || spec.references.definitions.size > 0 || spec.references.footnotes.size > 0;
}

/** Whether two string sets contain the same members. */
function sameLabels(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const label of a) if (!b.has(label)) return false;
  return true;
}

/** Whether two readings record the same thing. */
function sameReading(a: FieldSpec, b: FieldSpec): boolean {
  return a === b || a.blockReading === b.blockReading && sameLabels(a.references.definitions, b.references.definitions) &&
      sameLabels(a.references.footnotes, b.references.footnotes);
}

/** Add a definition's label to the labels of its kind. */
function touch(labels: BindingLabels, spec: DefinitionSpec): void {
  switch (spec.kind) {
    case 'definition':
      labels.definitions.add(spec.identifier);
      break;
    case 'footnote':
      labels.footnotes.add(spec.identifier);
      break;
    default: {
      const exhaustive: never = spec.kind;
      throw new Error(`Unknown definition kind: ${exhaustive}`);
    }
  }
}

/**
 * Map the definition anchors and read the definitions in the changed ranges again. An anchor
 * outside every changed range still starts the same node, unchanged. A definition a changed
 * range overlaps keeps its anchor when its label is the same, and gets a new one otherwise; a
 * change inside a definition, to its destination or in a footnote's body, touches its label but
 * moves no anchor.
 */
function updateOccurrences(occurrences: DecorationSet, doc: Node, changes: Changes): OccurrenceUpdate {
  const removed: DefinitionSpec[] = [];
  const mapped = occurrences.map(changes.mapping, doc, { onRemove: spec => removed.push(spec as DefinitionSpec) });
  const found = new Map<number, DefinitionSpec>();
  for (const change of changes.ranges) {
    doc.nodesBetween(change.start, change.end, (node, position) => {
      const spec = definitionSpec(node);
      if (spec) found.set(position, spec);
      return !node.isTextblock;
    });
  }
  const stale: Decoration[] = [];
  const added: Decoration[] = [];
  for (const [position, spec] of found) {
    const existing = anchorAt(mapped, position);
    const previous: DefinitionSpec | undefined = existing?.spec;
    if (previous && previous.kind === spec.kind && previous.identifier === spec.identifier) continue;
    if (existing) {
      stale.push(existing);
      removed.push(existing.spec);
    }
    // A definition with an empty label binds nothing until its label is settled.
    if (spec.identifier) added.push(anchor(position, spec));
  }
  const touched = new BindingLabels();
  for (const spec of found.values()) if (spec.identifier) touch(touched, spec);
  for (const spec of removed) touch(touched, spec);
  // `add` consumes its array. The index still needs `added`.
  return { occurrences: mapped.remove(stale).add(doc, added.slice()), removed, added, touched };
}

/** Map the field anchors and replace those whose readings changed. */
function updateFields(fields: DecorationSet, tr: Transaction, changes: Changes, recordedReadings: readonly FieldReading[]): FieldUpdate {
  const removed: FieldSpec[] = [];
  const mapped = fields.map(changes.mapping, tr.doc, { onRemove: spec => removed.push(spec as FieldSpec) });
  const readings = fieldReadings(fields, tr, changes, recordedReadings);
  const stale: Decoration[] = [];
  const added: Decoration[] = [];
  for (const [position, spec] of readings) {
    const existing = anchorAt(mapped, position);
    if (existing && sameReading(existing.spec, spec)) continue;
    if (existing) {
      stale.push(existing);
      removed.push(existing.spec);
    }
    if (recorded(spec)) added.push(anchor(position, spec));
  }
  // `add` consumes its array. The index still needs `added`.
  return { fields: mapped.remove(stale).add(tr.doc, added.slice()), removed, added };
}

/**
 * A field read during the transaction can itself be kept by a later replacement.
 * Its latest reading takes precedence over the one in the original document.
 */
function fieldReadings(fields: DecorationSet, tr: Transaction, changes: Changes, recordedReadings: readonly FieldReading[]): Map<number, FieldSpec> {
  const retained = changes.mapping.maps.length ? retainedReadings(fields, tr, changes.ranges) : new Map<Node, FieldSpec>();
  const readings = new Map<number, FieldSpec>();
  for (const reading of recordedReadings) {
    const position = readingPosition(tr.doc, reading, changes);
    if (position !== null) readings.set(position, reading.spec);
    else retained.set(reading.node, reading.spec);
  }
  if (retained.size) {
    retainGaps(tr, retained);
    for (const change of changes.ranges) {
      tr.doc.nodesBetween(change.start, change.end, (node, position) => {
        const spec = retained.get(node);
        if (spec && !readings.has(position)) readings.set(position, spec);
        return !node.isTextblock;
      });
    }
  }
  return readings;
}

/** The readings of the old field nodes in the changed ranges, which a replacement may have kept. */
function retainedReadings(fields: DecorationSet, tr: Transaction, changes: readonly Change[]): Map<Node, FieldSpec> {
  const retained = new Map<Node, FieldSpec>();
  for (const change of changes) {
    for (const field of fields.find(change.from, change.to)) {
      const node = tr.before.nodeAt(field.from);
      if (node) retained.set(node, field.spec);
    }
  }
  return retained;
}

/**
 * A replace-around step can keep a field's entire content while rebuilding its parent
 * textblock. Follow that field through the gap only when its markup also stayed the same.
 */
function retainGaps(tr: Transaction, retained: Map<Node, FieldSpec>): void {
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i]!;
    if (!(step instanceof ReplaceAroundStep) || step.gapFrom === step.gapTo) continue;
    const before = tr.docs[i]!.resolve(step.gapFrom).parent;
    const spec = retained.get(before);
    if (!spec || before.content.size !== step.gapTo - step.gapFrom) continue;
    const after = (tr.docs[i + 1] ?? tr.doc).resolve(step.from + step.insert).parent;
    if (after.content === before.content && after.sameMarkup(before) && !retained.has(after)) retained.set(after, spec);
  }
}

/** A mapped range identifies a single field only while both of its boundary tokens survive. */
function readingPosition(doc: Node, reading: FieldReading, changes: Changes): number | null {
  const mapping = changes.mappingFrom(reading.step);
  const start = mapping.mapResult(reading.position, 1);
  const end = mapping.mapResult(reading.position + reading.node.nodeSize, -1);
  if (start.deleted || end.deleted || start.pos >= end.pos) return null;
  const node = doc.nodeAt(start.pos);
  return node?.isTextblock && start.pos + node.nodeSize === end.pos ? start.pos : null;
}

/** The index changes of one transaction's removed and added anchors. */
function labelChanges(occurrenceUpdate: OccurrenceUpdate, fieldUpdate: FieldUpdate): LabelChanges {
  const changes = new LabelChanges();
  for (const spec of occurrenceUpdate.removed) definitionDeltas(changes, spec).remove(spec.identifier);
  for (const added of occurrenceUpdate.added) {
    const spec: DefinitionSpec = added.spec;
    definitionDeltas(changes, spec).add(spec.identifier, added.from);
  }
  for (const spec of fieldUpdate.removed) {
    changes.fields--;
    for (const label of spec.references.definitions) changes.definitionDependents.remove(label);
    for (const label of spec.references.footnotes) changes.footnoteDependents.remove(label);
  }
  for (const added of fieldUpdate.added) {
    const spec: FieldSpec = added.spec;
    changes.fields++;
    for (const label of spec.references.definitions) changes.definitionDependents.add(label, added.from);
    for (const label of spec.references.footnotes) changes.footnoteDependents.add(label, added.from);
  }
  return changes;
}

/** The deltas of the table that holds definitions of `spec`'s kind. */
function definitionDeltas(changes: LabelChanges, spec: DefinitionSpec): LabelDeltas {
  switch (spec.kind) {
    case 'definition':
      return changes.definitions;
    case 'footnote':
      return changes.footnotes;
    default: {
      const exhaustive: never = spec.kind;
      throw new Error(`Unknown definition kind: ${exhaustive}`);
    }
  }
}

/** An index whose anchors are the decorations of both sets, with nothing to map. */
function buildIndex(occurrences: DecorationSet, fields: DecorationSet): LabelIndex {
  const added: OccurrenceUpdate = { occurrences, removed: [], added: occurrences.find(), touched: new BindingLabels() };
  return LabelIndex.empty.update(null, labelChanges(added, { fields, removed: [], added: fields.find() }));
}

/**
 * Find the binding of each touched label again. A footnote label is bound while any footnote
 * definition has it; a link label is bound to its earliest definition, read from the node, so
 * locating the label's definitions costs the number of its definitions, not of the document's.
 */
function readBindings(before: BindingSet, index: LabelIndex, doc: Node, touched: BindingLabels): BindingUpdate {
  const changed = new BindingLabels();
  const types = doc.type.schema.nodes;
  const located = index.definitions.locate(touched.definitions, index.journal, (label, position) => {
    const node = doc.nodeAt(position);
    return node?.type === types.linkReferenceDefinition && node.attrs.identifier === label;
  });
  let definitions: Map<string, Bindings.Definition> | null = null;
  for (const label of touched.definitions) {
    const positions = located.positions.get(label) ?? [];
    const first = positions.length ? Math.min(...positions) : null;
    const meaning = first === null ? null : definitionMeaning(doc.nodeAt(first)!);
    const previous = before.definitions.get(label);
    if (meaning ? previous?.destination === meaning.destination && previous.title === meaning.title : !previous) continue;
    definitions ??= new Map(before.definitions);
    if (meaning) definitions.set(label, meaning);
    else definitions.delete(label);
    changed.definitions.add(label);
  }
  let footnotes: Set<string> | null = null;
  for (const label of touched.footnotes) {
    const bound = index.footnotes.count(label) > 0;
    if (bound === before.footnotes.has(label)) continue;
    footnotes ??= new Set(before.footnotes);
    if (bound) footnotes.add(label);
    else footnotes.delete(label);
    changed.footnotes.add(label);
  }
  return {
    index: index.withDefinitions(located.table),
    definitions: definitions ?? before.definitions,
    footnotes: footnotes ?? before.footnotes,
    changed,
  };
}

/**
 * Give the dependents of each changed label fresh anchors. Correction reads exactly these
 * fields next, and a definition being edited changes its label on every keystroke, so each
 * keystroke maps the anchors through one transaction instead of all since they were placed.
 */
function locateDependents(index: LabelIndex, fields: DecorationSet, changed: BindingLabels): LabelIndex {
  if (!changed.size) return index;
  const definitions: LabelTable.Located = index.definitionDependents.locate(
    changed.definitions,
    index.journal,
    (label, position) => fieldAt(fields, position)?.references.definitions.has(label) ?? false,
  );
  const footnotes: LabelTable.Located = index.footnoteDependents.locate(
    changed.footnotes,
    index.journal,
    (label, position) => fieldAt(fields, position)?.references.footnotes.has(label) ?? false,
  );
  return index.withDependents(definitions.table, footnotes.table);
}
