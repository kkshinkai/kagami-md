/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { MarkType, ResolvedPos } from 'prosemirror-model';
import { type EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { fieldSource } from '../parse/field.js';
import { walkInline } from '../parse/inline.js';
import { isYAMLStringValue } from '../parse/scalar.js';
import { BindingState } from '../state/bindings.js';
import { MarkRun } from '../state/markrun.js';
import { getParser, readYAMLReference, recordYAMLReference } from '../state/parser.js';
import { DelimitedSyntax, type Phrasing, type Syntax, type YAMLScalarSyntax } from '../syntax/index.js';
import { pendingMarks, schema } from '../types/schema.js';

interface Occurrence {
  readonly type: MarkType | null;
  readonly start: number;
  readonly end: number;
}

interface Reading {
  readonly syntax: readonly Syntax[];
  readonly reference: YAMLScalarSyntax.Reference | null;
}

interface Replacement {
  readonly source: string;
  readonly syntax: readonly Syntax[];
  apply(): Transaction;
}

const transparent = new Set([
  schema.marks.emphasis,
  schema.marks.strongEmphasis,
  schema.marks.strikethrough,
  schema.marks.highlight,
]);

/** One completion reading shares its field, parser mode, source offsets and marked occurrences. */
export class CompletionField {
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly caret: number;
  readonly mode: Phrasing | 'yamlScalar';
  readonly tokens: readonly Occurrence[];
  private parsed: readonly Syntax[] | null = null;

  private constructor(readonly state: EditorState, readonly head: ResolvedPos) {
    this.source = fieldSource(head.parent);
    this.start = head.start();
    this.end = head.end();
    this.caret = head.parentOffset;
    if (head.parent.type === schema.nodes.yamlScalar) this.mode = 'yamlScalar';
    else if (head.parent.type === schema.nodes.tableParagraph) this.mode = 'tableCell';
    else if (head.parent.type === schema.nodes.heading) {
      this.mode = head.parent.attrs.form === 'atx' ? 'atxHeading' : 'setextHeading';
    } else this.mode = 'paragraph';
    this.tokens = this.readTokens();
  }

  static read(state: EditorState): CompletionField | null {
    const selection = state.selection;
    if (!(selection instanceof TextSelection) || !selection.empty) return null;
    const type = selection.$head.parent.type;
    if (type === schema.nodes.yamlScalar) {
      if (!getParser(state).frontmatterReference || !isYAMLStringValue(selection.$head)) return null;
    } else if (type !== schema.nodes.paragraph && type !== schema.nodes.heading && type !== schema.nodes.tableParagraph) return null;
    const field = new CompletionField(state, selection.$head);
    if (field.tokens.some(token => token.type && pendingMarks.has(token.type) && field.caret >= token.start))
      return null;
    return field;
  }

  get syntax(): readonly Syntax[] {
    return this.parsed ??= this.parse(this.source).syntax;
  }

  /** A prompt cannot cross a line or start at an escaped marker. */
  starts(from: number): boolean {
    const before = this.source.slice(0, this.caret);
    const lineStart = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1;
    return from >= lineStart &&
      !this.tokens.some(token => token.type === schema.marks.backslashEscape && token.start + 1 === from);
  }

  /** A replacement is checked in the same field and parser mode as its prompt. */
  parse(source: string, firstInBlockQuote = false): Reading {
    const parser = getParser(this.state);
    if (this.mode === 'yamlScalar') {
      const reference = source === this.source
        ? readYAMLReference(this.state, this.head.parent)
        : parser.frontmatterReference!(source);
      return { syntax: reference ? [reference.node] : [], reference };
    }
    const analysis = parser.transduce(source, {
      bindings: BindingState.get(this.state),
      phrasing: this.mode,
      firstInListItem: false,
      firstInBlockQuote,
    });
    if (analysis.kind !== 'inline') return { syntax: [], reference: null };
    const tokens: Syntax[] = [];
    walkInline(analysis.children, node => {
      if (node instanceof DelimitedSyntax) return;
      tokens.push(node);
      return false;
    });
    return { syntax: tokens, reference: null };
  }

  /** The trigger inspects the proposed reading before committing the exact edit it checked. */
  replace(from: number, to: number, value: string, firstInBlockQuote = false): Replacement | null {
    if (from < this.start || to > this.end || !value || /[\r\n]/u.test(value)) return null;
    const source = this.source.slice(0, from - this.start) + value + this.source.slice(to - this.start);
    const { syntax, reference } = this.parse(source, firstInBlockQuote);
    return {
      source,
      syntax,
      apply: () => {
        const tr = this.state.tr.insertText(value, from, to);
        tr.setSelection(TextSelection.create(tr.doc, from + value.length));
        if (reference) recordYAMLReference(tr, this.head.before(), reference);
        return tr;
      },
    };
  }

  /** Formatting is transparent to completion. Bare delimiters still interrupt a prompt. */
  private readTokens(): Occurrence[] {
    const { meta } = schema.marks;
    const runs = MarkRun.outer(this.head.parent, (type, piece) =>
      type === meta
        ? piece.marks.every(mark => mark.type === meta || transparent.has(mark.type))
        : !transparent.has(type));
    return runs.map(({ mark, from, to }) => ({ type: mark.type === meta ? null : mark.type, start: from, end: to }));
  }
}
