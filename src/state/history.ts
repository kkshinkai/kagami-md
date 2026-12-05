/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { closeHistory, history, isHistoryTransaction, redoDepth, undoDepth } from 'prosemirror-history';
import { PluginKey, type EditorState, type Plugin, type Transaction } from 'prosemirror-state';

const boundary = new PluginKey('command-history-boundary');

interface HistoryOrigin {
  readonly isUndoing: boolean;
  readonly isRedoing: boolean;
}

const directChange: HistoryOrigin = Object.freeze({ isUndoing: false, isRedoing: false });
const undoChange: HistoryOrigin = Object.freeze({ isUndoing: true, isRedoing: false });
const redoChange: HistoryOrigin = Object.freeze({ isUndoing: false, isRedoing: true });

/** Install native history, including the corrections that follow each document edit. */
export function historyPlugin(): Plugin {
  return history();
}

/** History and its appended transactions restore an earlier document. */
export function restoringHistory(transactions: readonly Transaction[]): boolean {
  return transactions.some(tr => {
    if (isHistoryTransaction(tr)) return true;
    const appended: Transaction | undefined = tr.getMeta('appendedTransaction');
    return appended !== undefined && isHistoryTransaction(appended);
  });
}

/** Classify whether a settled document change came from undo, redo, or an ordinary edit. */
export function historyOrigin(
  transactions: readonly Transaction[],
  before: EditorState,
  after: EditorState,
): HistoryOrigin {
  if (!transactions.some(isHistoryTransaction)) return directChange;
  if (undoDepth(after) < undoDepth(before)) return undoChange;
  if (redoDepth(after) < redoDepth(before)) return redoChange;
  return directChange;
}

/** Start an undo event that ends after the document's corrections have run. */
export function isolateHistory(transaction: Transaction): Transaction {
  return closeHistory(transaction).setMeta(boundary, true);
}

/** Close the event after every correction sweep, before the result is published. */
export function finishHistory(state: EditorState, transactions: readonly Transaction[]): EditorState {
  if (!transactions.some(transaction => transaction.getMeta(boundary))) return state;
  // Native correction hooks run in rounds. Only the state owner knows when every
  // feature has finished, so it closes the command's event after the native loop.
  return state.applyTransaction(closeHistory(state.tr)).state;
}
