/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type Command as PMCommand, type EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { CellSelection } from 'prosemirror-tables';
import { calloutToQuote, setCalloutType } from '../schema/callout.js';
import { setCodeLanguage } from '../schema/code.js';
import { changeFrontmatterType, entryAt, insertFrontmatterEntry, moveFrontmatterEntry, removeFrontmatterEntry, setFrontmatterFlow } from '../schema/frontmatter.js';
import type { EditorLoc } from '../source/index.js';
import { isolateHistory } from '../state/history.js';
import type { KagamiState } from '../state/state.js';
import { alignTableColumns, deleteTableColumn, deleteTableRow, insertTableAxis, moveTableColumn, moveTableRow, onTableAxis, tableGrid } from '../table/table.js';
import type { KagamiMD } from './editor.js';

/** Execute a document command. Unresolvable positions, indices, and text ranges leave the state untouched. */
export function executeDocumentCommand(state: KagamiState, command: KagamiState.Command): boolean {
  if (command.type === 'replace-text') {
    return state.runCommand(replaceTextRange(command.range.from, command.range.to, command.text));
  }
  const pos = command.target.pos;
  if (!isValidDocPos(state.editorState.doc, pos)) return false;
  switch (command.type) {
    case 'set-code-block-language':
      return state.runCommand(setCodeLanguage(pos, command.language || null));
    case 'set-callout-type':
      return state.runCommand(setCalloutType(command.calloutType, pos));
    case 'convert-callout-to-quote':
      return state.runCommand(calloutToQuote(pos));
    case 'set-frontmatter-value-type':
      return state.runCommand(frontmatterEdit(docState => changeFrontmatterType(docState, pos, command.valueType)));
    case 'set-frontmatter-flow':
      return state.runCommand(frontmatterEdit(docState => setFrontmatterFlow(docState, pos, command.flow)));
    case 'insert-frontmatter-entry':
      return state.runCommand(frontmatterEdit(docState => {
        const entry = entryAt(docState.doc, pos);
        if (!entry) return null;
        const offset = command.side === 'after' ? 1 : 0;
        return insertFrontmatterEntry(docState, entry.parentPos, entry.index + offset);
      }));
    case 'move-frontmatter-entry':
      return state.runCommand(frontmatterEdit(docState => moveFrontmatterEntry(docState, pos, command.side)));
    case 'delete-frontmatter-entry':
      return state.runCommand(frontmatterEdit(docState => removeFrontmatterEntry(docState, pos)));
    case 'insert-table-axis': {
      const { axis, index } = command.target;
      if (!Number.isSafeInteger(index) || index < 0) return false;
      return state.runCommand(onTableAxis(pos, axis, index, insertTableAxis(axis, command.side)));
    }
    case 'move-table-axis': {
      const { axis, index } = command.target;
      if (
        !Number.isSafeInteger(index) || index < 0 ||
        !Number.isSafeInteger(command.toIndex) || command.toIndex < 0
      ) return false;
      const move = axis === 'row' ? moveTableRow(index, command.toIndex) : moveTableColumn(index, command.toIndex);
      return state.runCommand(onTableAxis(pos, axis, index, move));
    }
    case 'set-table-column-align': {
      const { index } = command.target;
      if (!Number.isSafeInteger(index) || index < 0) return false;
      return state.runCommand(alignTableColumns(command.align, pos, index));
    }
    case 'delete-table-axis': {
      const { axis, index } = command.target;
      if (!Number.isSafeInteger(index) || index < 0) return false;
      const remove = axis === 'row' ? deleteTableRow : deleteTableColumn;
      return state.runCommand(onTableAxis(pos, axis, index, remove));
    }
  }
  command satisfies never;
  return false;
}

/** Resolve mounted widget owners before running their command against the current document. */
export function executeEditorCommand(editor: KagamiMD, command: KagamiMD.Command): boolean {
  if (editor.isReadOnly()) return false;
  switch (command.type) {
    case 'apply-trigger':
      return editor.triggers.applyTrigger(command.triggerId, command.value);
    case 'dismiss-trigger':
      return editor.triggers.dismissTrigger(command.triggerId);
    case 'replace-text':
      return executeDocumentCommand(editor.state, command);
  }
  const resolved = resolveMountedCommand(editor, command);
  return resolved !== null && executeDocumentCommand(editor.state, resolved);
}

/** Translate a mounted block or table command into its document-coordinate equivalent, or return null. */
function resolveMountedCommand(
  editor: KagamiMD,
  command: Exclude<KagamiMD.Command, { readonly type: 'apply-trigger' | 'dismiss-trigger' | 'replace-text'; }>,
): KagamiMD.DocumentCommand | null {
  switch (command.type) {
    case 'set-code-block-language':
    case 'set-callout-type':
    case 'convert-callout-to-quote':
    case 'set-frontmatter-value-type':
    case 'set-frontmatter-flow':
    case 'insert-frontmatter-entry':
    case 'move-frontmatter-entry':
    case 'delete-frontmatter-entry': {
      if (command.target.type === 'pos') return { ...command, target: command.target };
      const pos = editor.widgets.resolveControlPos(command.target.controlId);
      if (pos === undefined) return null;
      return { ...command, target: { type: 'pos', pos: pos as EditorLoc } };
    }
    case 'insert-table-axis':
    case 'move-table-axis':
    case 'delete-table-axis': {
      if (command.target.type === 'pos') return { ...command, target: command.target };
      const binding = editor.widgets.resolveTableControl(command.target.controlId);
      if (!binding) return null;
      return {
        ...command,
        target: { type: 'pos', pos: binding.pos as EditorLoc, axis: binding.axis, index: binding.index },
      };
    }
    case 'set-table-column-align': {
      if (command.target.type === 'pos') return { ...command, target: command.target };
      const binding = editor.widgets.resolveTableControl(command.target.controlId);
      if (!binding || binding.axis !== 'column') return null;
      return {
        type: 'set-table-column-align',
        target: { type: 'pos', pos: binding.pos as EditorLoc, index: binding.index },
        align: command.align,
      };
    }
  }
  command satisfies never;
  return null;
}

/** Select a table row or column before a mounted clipboard operation. */
export function selectTableAxis(editor: KagamiMD, target: KagamiMD.TableAxisTarget): boolean {
  const resolved = target.type === 'pos' ? target : editor.widgets.resolveTableControl(target.controlId);
  if (!resolved) return false;
  const { pos, axis, index } = resolved;
  const base = editor.state.editorState;
  if (!isValidDocPos(base.doc, pos) || !Number.isSafeInteger(index) || index < 0) return false;
  const table = base.doc.nodeAt(pos);
  const map = tableGrid(table);
  if (!table || !map) return false;
  const count = axis === 'row' ? map.height : map.width;
  if (index >= count) return false;
  const row = axis === 'row' ? index : 0;
  const column = axis === 'column' ? index : 0;
  const cell = base.doc.resolve(pos + 1 + map.positionAt(row, column, table));
  const selection = axis === 'row' ? CellSelection.rowSelection(cell) : CellSelection.colSelection(cell);
  if (!base.selection.eq(selection)) {
    editor.state.applyTransaction(base.tr.setSelection(selection), base);
    if (editor.isDisposed()) return false;
    if (target.type === 'control' && !editor.widgets.resolveTableControl(target.controlId)) return false;
  }
  return !editor.state.editorState.selection.empty;
}

/** Only safe integer offsets within this document may reach ProseMirror's position lookups. */
function isValidDocPos(doc: Node, pos: number): boolean {
  return Number.isSafeInteger(pos) && pos >= 0 && pos <= doc.content.size;
}

/** Replace a range in one editable text field and place the caret after the replacement. */
function replaceTextRange(from: number, to: number, text: string): PMCommand {
  return (state, dispatch) => {
    const size = state.doc.content.size;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > size) return false;
    const $from = state.doc.resolve(from);
    const $to = state.doc.resolve(to);
    if (!$from.parent.isTextblock || !$from.sameParent($to)) return false;
    if ($from.parent.type === state.schema.nodes.yamlScalar && $from.parent.attrs.tag === 'boolean') return false;
    if (dispatch) {
      const tr = isolateHistory(state.tr).insertText(text, from, to);
      tr.setSelection(TextSelection.create(tr.doc, from + text.length));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Run a structured edit through the normal command gate. A null transaction declines the command. */
function frontmatterEdit(build: (state: EditorState) => Transaction | null): PMCommand {
  return (state, dispatch) => {
    const tr = build(state);
    if (!tr) return false;
    dispatch?.(tr);
    return true;
  };
}
