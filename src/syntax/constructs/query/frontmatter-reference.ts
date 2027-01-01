/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Code, Construct, Effects, InitialConstruct, State } from '../../types/index.js';
import { codes, types } from '../../kernel/utils/symbol/index.js';
import { text as tag } from '../text/tag.js';
import { text as wikilink } from '../text/wikilink.js';

/** One decoded YAML string value, with ordinary spaces on either side of one reference. */
export function frontmatterReference(tags: boolean, wikilinks: boolean): InitialConstruct {
  const reference: Construct = { partial: true, tokenize: tokenizeReference };
  return { tokenize: initialize };

  function initialize(effects: Effects): State {
    return effects.attempt(reference, end, literal);

    /** The whole attempt failed. No part of the value is a reference. */
    function literal(code: Code): State | undefined {
      if (code === codes.eof) return end(code);
      effects.enter(types.data);
      return inside(code);
    }

    function inside(code: Code): State | undefined {
      if (code === codes.eof) {
        effects.exit(types.data);
        return end(code);
      }
      effects.consume(code);
      return inside;
    }

    function end(code: Code): undefined {
      effects.consume(code);
    }
  }

  function tokenizeReference(effects: Effects, ok: State, nok: State): State {
    return spaces(before);

    /**
     * At the only possible opening. An exclamation mark cannot start a value reference.
     *
     * ```yaml
     * > | "  [[Alice]] "
     *        ^
     * ```
     */
    function before(code: Code): State | undefined {
      if (tags && code === codes.numberSign) return effects.attempt(tag, spaces(after), nok)(code);
      if (wikilinks && code === codes.leftSquareBracket) {
        return effects.attempt(wikilink, spaces(after), nok)(code);
      }
      return nok(code);
    }

    /** A suffix other than spaces cancels the whole reading. */
    function after(code: Code): State | undefined {
      return code === codes.eof ? ok(code) : nok(code);
    }

    /** Keep the padding as data in the decoded string's coordinates. */
    function spaces(next: State): State {
      return start;

      function start(code: Code): State | undefined {
        if (code !== codes.space) return next(code);
        effects.enter(types.data);
        return more(code);
      }

      function more(code: Code): State | undefined {
        if (code !== codes.space) {
          effects.exit(types.data);
          return next(code);
        }
        effects.consume(code);
        return more;
      }
    }
  }
}
