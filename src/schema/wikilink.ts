/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type TriggerPrompt, triggerRange, type TriggerSource } from '../editor/trigger.js';
import { BackslashEscapeSyntax, type Syntax, TriviaTokenSyntax, WikiEmbedSyntax, WikilinkSyntax } from '../syntax/index.js';
import { CompletionField } from './completionfield.js';

/** A target completion retains the original embed marker, alias, size and table delimiter spelling. */
export interface WikilinkPrompt extends TriggerPrompt {
  readonly embed: boolean;
  readonly alias: string | null;
  readonly size: string | null;
  readonly tableEscape: string;
}

/** Find the parsed link or embed with the opening marker owned by this prompt. */
function findWikilink(syntax: readonly Syntax[], from: number, embed: boolean): WikilinkSyntax | WikiEmbedSyntax | undefined {
  return syntax.find((token): token is WikilinkSyntax | WikiEmbedSyntax =>
    token.start === from &&
    (embed ? token instanceof WikiEmbedSyntax : token instanceof WikilinkSyntax)
  );
}

/** The cell's escape before an alias delimiter belongs to the table, outside the destination. */
function tablePipeEscape(link: WikilinkSyntax | WikiEmbedSyntax) {
  const last = link.target.children.at(-1);
  return last instanceof TriviaTokenSyntax && last.type === 'tablePipeEscape' ? last : null;
}

/** Complete the target while retaining the suffix exactly as the parser divided it. */
export const wikilinkTriggerSource: TriggerSource<WikilinkPrompt> = {
  type: 'wikilink',
  /** Recognize a target at the caret, including an unfinished opening frame on this line. */
  match(state) {
    const field = CompletionField.read(state);
    if (!field) return null;
    const before = field.source.slice(0, field.caret);
    const bracketsFrom = before.lastIndexOf('[[');
    if (bracketsFrom < 0) return null;
    const hasBang = bracketsFrom > 0 && before[bracketsFrom - 1] === '!';
    const embed = hasBang && field.starts(bracketsFrom - 1) &&
      !field.syntax.some(token => token instanceof BackslashEscapeSyntax && token.end === bracketsFrom);
    const from = embed ? bracketsFrom - 1 : bracketsFrom;
    const openerLength = embed ? 3 : 2;
    if (!field.starts(from)) return null;
    const link = findWikilink(field.syntax, from, embed);
    if (link) {
      const escape = tablePipeEscape(link);
      const targetContentEnd = escape?.start ?? link.aliasDelimiter?.start ?? link.closingBrackets.start;
      if (field.caret > targetContentEnd) return null;
      const sizeToken = link instanceof WikiEmbedSyntax ? link.size : null;
      const alias = link.aliasDelimiter
        ? field.source.slice(link.aliasDelimiter.end, sizeToken?.start ?? link.closingBrackets.start) : null;
      const size = sizeToken ? field.source.slice(sizeToken.start, link.closingBrackets.start) : null;
      const tableEscape = escape ? field.source.slice(escape.start, escape.end) : '';
      const query = field.source.slice(link.openingBrackets.end, field.caret);
      return { query, from: field.start + from, to: field.start + link.end, openerLength, embed, alias, size, tableEscape };
    }
    if (from < before.lastIndexOf('#')) return null;
    const queryFrom = from + openerLength;
    const query = field.source.slice(queryFrom, field.caret);
    if (field.tokens.some(token => token.end > from && token.start < field.caret)) return null;
    if (query.includes('[') || query.includes('|') || query.includes(']')) return null;
    // Reuse an existing empty closing frame on the same line, such as [[]].
    const closing = field.source.indexOf(']]', field.caret);
    const emptyFrame = closing >= 0 && /^[ \t]*$/.test(field.source.slice(queryFrom, closing)) &&
      !field.tokens.some(token => token.end > from && token.start < closing + 2);
    const to = field.start + (emptyFrame ? closing + 2 : field.caret);
    if (field.mode === 'yamlScalar') {
      // A proposed page name must be able to occupy this entire value, even before the closing brackets exist.
      const candidate = field.replace(field.start + queryFrom, to, 'page]]');
      if (!candidate || !findWikilink(candidate.syntax, from, false)) return null;
    }
    return { query, from: field.start + from, to, openerLength, embed, alias: null, size: null, tableEscape: '' };
  },
  /** Accept a page choice only when reparsing the same field produces the promised occurrence. */
  apply(value, prompt, state) {
    const field = CompletionField.read(state);
    if (!field || !value || /[\r\n]/u.test(value) || value.includes('|') || value.includes(']]') || value.includes('['))
      return null;
    const prefix = prompt.embed ? '![[' : '[[';
    const alias = prompt.alias === null ? '' : `|${prompt.alias}`;
    const size = prompt.size ?? '';
    const replacement = `${prefix}${value}${prompt.tableEscape}${alias}${size}]]`;
    const candidate = field.replace(prompt.from, prompt.to, replacement);
    if (!candidate) return null;
    const { source, syntax } = candidate;
    const from = prompt.from - field.start;
    const token = findWikilink(syntax, from, prompt.embed);
    if (!token || token.end !== from + replacement.length || token.destination !== value) return null;
    const escape = tablePipeEscape(token);
    const valid = Boolean(escape) === Boolean(prompt.tableEscape) &&
      source.slice(token.target.start, escape?.start ?? token.target.end) === value &&
      source.slice(token.openingBrackets.end, token.closingBrackets.start) === replacement.slice(prefix.length, -2) &&
      Boolean(token.aliasDelimiter) === (prompt.alias !== null);
    return valid ? candidate.apply() : null;
  },
  /** Replacement spelling participates in prompt changes even when the visible query stays the same. */
  same: (a, b) => a.embed === b.embed && a.alias === b.alias && a.size === b.size && a.tableEscape === b.tableEscape,
  /** Publish the target and editable alias while retaining the raw suffix in the prompt. */
  snapshot: (id, prompt, rect) => ({
    type: 'wikilink',
    id,
    range: triggerRange(prompt.from, prompt.to),
    embed: prompt.embed,
    query: prompt.query,
    alias: prompt.alias,
    rect,
  }),
};
