/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type Command, type EditorState, TextSelection } from 'prosemirror-state';
import { convert, insert } from '../transform/transform.js';

/** Insert text into a math block or a block expression. */
export function insertLiteralText(text: string): Command {
  return (state, dispatch) => {
    if (!inLiteral(state)) return false;
    if (dispatch) dispatch(state.tr.insertText(text).scrollIntoView());
    return true;
  };
}

/** Enter adds a line, or leaves an empty last line of a rendered literal block. */
export const enterLiteral: Command = (state, dispatch, view) => {
  if (!inLiteral(state)) return false;
  const selection = state.selection;
  const parent = selection.$from.parent;
  if (
    selection.empty && selection.$from.parentOffset === parent.content.size &&
    (!parent.content.size || parent.textContent.endsWith('\n'))
  ) return exitLiteral(state, dispatch, view);
  return insertLiteralText('\n')(state, dispatch, view);
};

/** Leave a literal block for a following empty paragraph without consuming authored following text. */
export const exitLiteral: Command = (state, dispatch) => {
  if (!inLiteral(state)) return false;
  if (!dispatch) return true;
  const from = state.selection.$from;
  const transaction = state.tr;
  if (from.parent.content.size === 0) {
    convert(transaction, from.before(), state.schema.nodes.paragraph!, {});
  } else {
    if (from.parent.textContent.endsWith('\n')) transaction.insertText('', from.end() - 1, from.end());
    const after = transaction.mapping.map(from.after());
    const next = transaction.doc.resolve(after).nodeAfter;
    if (next?.type !== state.schema.nodes.paragraph || next.content.size) {
      insert(transaction, after, state.schema.nodes.paragraph!, {});
    }
    transaction.setSelection(TextSelection.create(transaction.doc, after + 1));
  }
  dispatch(transaction.scrollIntoView());
  return true;
};

/** Remove one indentation unit from the current literal line. */
export const dedentLiteral: Command = (state, dispatch) => {
  if (!inLiteral(state)) return false;
  const from = state.selection.$from;
  const text = from.parent.textContent;
  const start = text.slice(0, from.parentOffset).lastIndexOf('\n') + 1;
  let length = 0;
  if (text[start] === '\t') length = 1;
  else if (text[start] === ' ') length = text[start + 1] === ' ' ? 2 : 1;
  if (length && dispatch) dispatch(state.tr.insertText('', from.start() + start, from.start() + start + length));
  return true;
};

/** Rendered literal blocks share their source editing commands. */
function inLiteral(state: EditorState): boolean {
  const selection = state.selection;
  return selection instanceof TextSelection && selection.$from.sameParent(selection.$to) &&
    (selection.$from.parent.type === state.schema.nodes.mathBlock || selection.$from.parent.type === state.schema.nodes.expressionBlock);
}
