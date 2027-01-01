/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { isYAMLStringValue } from '../parse/scalar.js';
import { Parser, type YAMLScalarSyntax } from '../syntax/index.js';
import { composing, compositionCommit } from './input.js';

/** Completion runs before correction and again after correction applies its marks. */
interface YAMLInput {
  readonly field: Node;
  readonly reference: YAMLScalarSyntax.Reference | null;
}

const parserKey = new PluginKey<YAMLInput | null>('parser');
export const defaultParser = new Parser({ target: 'editor' });

/** Attach the document's compiled Markdown parser to the state configuration. */
export function parserPlugin(instance: Parser = defaultParser): Plugin {
  return new Plugin<YAMLInput | null>({
    key: parserKey,
    parser: instance,
    state: instance.frontmatterReference && {
      init: () => null,
      apply(tr, previous, before) {
        const head = tr.selection.$head;
        if (!isYAMLStringValue(head)) return null;
        const field = head.parent;
        const corrected = tr.getMeta(parserKey) as YAMLInput | undefined;
        if (corrected?.field === field) return corrected;
        if (previous?.field === field) return previous;
        if (
          !tr.getMeta(compositionCommit) &&
          (!tr.docChanged || before.selection.$head.parent === field || composing(before, [tr]) || tr.getMeta('appendedTransaction'))
        )
          return null;
        return { field, reference: instance.frontmatterReference!(field.textContent) };
      },
    },
  });
}

/** Share the active input with the correction pass. Other changed values are read in that pass. */
export function readYAMLReference(state: EditorState, field: Node): YAMLScalarSyntax.Reference | null {
  const input = parserKey.getState(state);
  if (input?.field === field) return input.reference;
  return getParser(state).frontmatterReference?.(field.textContent) ?? null;
}

/** The correction's new field has the same text as the input that produced its marks. */
export function recordYAMLReference(tr: Transaction, position: number, reference: YAMLScalarSyntax.Reference | null): void {
  const head = tr.selection.$head;
  if (head.depth && head.before() === position) tr.setMeta(parserKey, { field: head.parent, reference } satisfies YAMLInput);
}

export function getParser(state: EditorState): Parser {
  const plugin = parserKey.get(state);
  if (!plugin) throw new RangeError('The state has no parser');
  return plugin.spec.parser;
}
