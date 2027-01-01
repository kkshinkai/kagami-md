/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node, ResolvedPos } from 'prosemirror-model';
import { type EditorState, PluginKey, type PluginSpec, type Selection, TextSelection, type Transaction } from 'prosemirror-state';
import { pendingMarks, schema } from '../types/schema.js';
import { MarkRun } from './markrun.js';

/** The selection gesture whose original source presentation is still in use. */
interface NormalizationState {
  readonly isPointerActive: boolean;
  readonly isPointerSelecting: boolean;
  readonly gestureSelection: Selection | null;
  readonly presentationId: number;
  readonly modelOwned: boolean;
  readonly pointerSelection: boolean;
}

/** A change to gesture ownership, or a request to interpret its released endpoints. */
export interface NormalizationChange {
  readonly isPointerActive?: boolean;
  readonly isPointerSelecting?: boolean;
  readonly presentationId?: number;
  readonly gestureSelection?: Selection | null;
  readonly modelOwned?: boolean;
}

export const normalizationKey = new PluginKey<NormalizationState>('selection-normalization');

const idle: NormalizationState = {
  isPointerActive: false,
  isPointerSelecting: false,
  gestureSelection: null,
  presentationId: 0,
  modelOwned: false,
  pointerSelection: false,
};

/** Preserve a gesture's source endpoints and normalize a completed text selection. The view
 * supplies the selection whose source is presented, including its current formatting policy. */
export function normalization(editing: (state: EditorState) => TextSelection | null): PluginSpec<NormalizationState> {
  return {
    key: normalizationKey,
    state: {
      init: () => idle,
      apply: (tr, value, before) => mapGesture(tr, value, before, editing),
    },
  };
}

/** An edit takes ownership of the selection before its corrections run. */
function mapGesture(tr: Transaction, value: NormalizationState, before: EditorState, editing: (state: EditorState) => TextSelection | null): NormalizationState {
  if ((value.isPointerActive || value.isPointerSelecting) && tr.docChanged && !tr.getMeta('appendedTransaction')) {
    return { ...idle, presentationId: value.presentationId };
  }
  const change = tr.getMeta(normalizationKey) as NormalizationChange | undefined;
  const active = change?.isPointerActive ?? value.isPointerActive;
  // PM now prevents the browser default even for ordinary text drags. Its pointer
  // transaction identifies those selections until another handler supplies its own.
  const pointerSelection = active && (tr.selectionSet ? tr.getMeta('pointer') === true : change?.presentationId === undefined && value.pointerSelection);
  // A gesture can start as native text selection and be claimed later (for example,
  // tableEditing installs CellSelection only when the pointer leaves its starting cell).
  // That claim lasts through release, even after the owner's own dragging flag clears.
  // Merely pressing with an existing model selection does NOT claim a new gesture: the
  // transaction must actually install it. The next click can still place a normal caret.
  const modelOwned = active && (change?.modelOwned ??
    (value.modelOwned || tr.selectionSet && !(tr.selection instanceof TextSelection)));
  if (
    !change || change.isPointerActive === undefined && change.isPointerSelecting === undefined &&
      change.presentationId === undefined
  ) {
    const origin = value.isPointerActive || value.isPointerSelecting ? value.gestureSelection : null;
    return { ...value, modelOwned, pointerSelection, gestureSelection: origin?.map(tr.doc, tr.mapping) ?? null };
  }
  const begins = !value.isPointerActive && !value.isPointerSelecting &&
    (change.isPointerActive || change.isPointerSelecting);
  let origin = value.gestureSelection;
  if (change.gestureSelection !== undefined) origin = change.gestureSelection;
  else if (begins) origin = editing(before);
  return {
    isPointerActive: active,
    isPointerSelecting: change.isPointerSelecting ?? value.isPointerSelecting,
    gestureSelection: origin?.map(tr.doc, tr.mapping) ?? null,
    presentationId: change.presentationId ?? value.presentationId,
    modelOwned,
    pointerSelection,
  };
}

/** A stretch of a document or of a field, from one position to another. */
export interface Extent {
  readonly from: number;
  readonly to: number;
}

/** An outermost inline construct, taken with everything in it. */
interface Constituent extends Extent {
  readonly meta: readonly Extent[];
  readonly body: Extent | null;
}

/** The endpoints and whole constituents exposed by a text selection. */
export interface Revealing {
  readonly ends: readonly number[];
  readonly constituents: readonly Constituent[];
}

/** Only the fields containing selection ends are read, however large the document is. */
export function revealing(editing: TextSelection | null): Revealing {
  if (!editing) return { ends: [], constituents: [] };
  const ends = editing.empty ? [editing.$head] : [editing.$from, editing.$to];
  const fields = new Map<Node, readonly Constituent[]>();
  const constituents: Constituent[] = [];
  for (const end of ends) {
    if (!end.parent.isTextblock) continue;
    let field = fields.get(end.parent);
    if (!field) {
      field = readConstituents(end.parent);
      fields.set(end.parent, field);
    }
    constituents.push(...constituentsAt(field, end));
  }
  return { ends: ends.map(end => end.pos), constituents };
}

/** The same selection relation reveals every kind of construct, including nested ones. */
export function isRevealed(revealed: Revealing, construct: Extent): boolean {
  return revealed.ends.some(end => end >= construct.from && end <= construct.to) ||
    revealed.constituents.some(value => value.from <= construct.from && construct.to <= value.to);
}

/** A selection reveals whole outer runs, including every nested mark. The
 * marked pieces give live extents even while composition moves text. */
function readConstituents(field: Node): Constituent[] {
  const marks = schema.marks;
  const runs = MarkRun.outer(field, type =>
    type !== marks.meta && type !== marks.softLineBreak && type !== marks.hardLineBreak &&
    type !== marks.atxClosingSequence && !pendingMarks.has(type));
  return runs.map(run => {
    const meta: Extent[] = [];
    let bodyFrom: number | null = null;
    let bodyTo = 0;
    run.forEach((piece, from) => {
      const to = from + piece.nodeSize;
      if (piece.marks.some(mark => mark.type.spec.meta === true)) meta.push({ from, to });
      else {
        bodyFrom ??= from;
        bodyTo = to;
      }
    });
    return { from: run.from, to: run.to, meta, body: bodyFrom === null ? null : { from: bodyFrom, to: bodyTo } };
  });
}

/** The constituents a position is in or at the edge of, in document positions. */
function constituentsAt(field: readonly Constituent[], position: ResolvedPos): Constituent[] {
  const start = position.start();
  const offset = position.parentOffset;
  return field.filter(value => value.from <= offset && offset <= value.to).map(value => ({
    from: start + value.from,
    to: start + value.to,
    meta: value.meta.map(range => ({ from: start + range.from, to: start + range.to })),
    body: value.body && { from: start + value.body.from, to: start + value.body.to },
  }));
}

export function normalizeTextSelection(selection: TextSelection, origin: Selection | null): TextSelection | null {
  const shown = revealing(origin instanceof TextSelection ? origin : null);
  const from = normalizeEndpoint(selection.$from, false, shown);
  const to = normalizeEndpoint(selection.$to, true, shown);
  if (from === selection.from && to === selection.to) return null;
  const forward = selection.anchor <= selection.head;
  return TextSelection.create(selection.$from.doc, forward ? from : to, forward ? to : from);
}

function normalizeEndpoint(cursor: ResolvedPos, end: boolean, shown: Revealing): number {
  if (!cursor.parent.isTextblock) return cursor.pos;
  // An end that is at the edge of a constituent's body, with the constituent's markers
  // concealed beside it, is at the edge of the constituent as far as the user can see. An
  // image has no body: it is meta throughout, and an end is not moved over it.
  const constituent = constituentsAt(readConstituents(cursor.parent), cursor).find(value => value.body !== null && value.meta.length > 0 && cursor.pos === (end ? value.body.to : value.body.from));
  if (!constituent) return cursor.pos;
  // When the constituent was revealed at pointerdown, the user could deliberately select the
  // body without its markers. Keep those exact ends. This asks what revealing asks.
  if (shown.constituents.some(value => value.from === constituent.from && value.to === constituent.to))
    return cursor.pos;
  return end ? constituent.to : constituent.from;
}
