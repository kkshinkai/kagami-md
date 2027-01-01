/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-FileCopyrightText: Titus Wormer <tituswormer@gmail.com>
 * SPDX-License-Identifier: MPL-2.0 AND MIT
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Derived from micromark-extension-math, https://github.com/micromark/micromark-extension-math. */

import type { Code, Construct, Effects, State, TokenizeContext } from '../../types/index.js';
import { assert } from '../../kernel/assert.js'
import {factorySpace} from '../../kernel/factories/space/index.js'
import {markdownLineEnding} from '../../kernel/utils/character/index.js'
import {codes, constants, types} from '../../kernel/utils/symbol/index.js'
import {factoryClosingFence} from './closing-fence.js'

const nonLazyContinuation: Construct = {
  tokenize: tokenizeNonLazyContinuation,
  partial: true
}

/** Read the literal lines after a math or expression opener and its closing fence. */
export function factoryFencedBody(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  type: 'mathFlow' | 'expressionFlow',
  sizeOpen: number,
  initialSize: number
): State {
  const self = this
  const marker = type === 'mathFlow' ? codes.dollarSign : codes.rightCurlyBrace

  if (self.interrupt) return ok

  return effects.attempt(nonLazyContinuation, beforeNonLazyContinuation, after)

  /**
   * After eol/eof, at a non-lazy closing fence or content.
   *
   * ```markdown
   *   | {{
   * > | value
   *     ^
   * > | }}
   *     ^
   * ```
   */
  function beforeNonLazyContinuation(code: Code): State | undefined {
    return effects.attempt(
      {tokenize: tokenizeClosingFence, partial: true},
      after,
      contentStart
    )(code)
  }

  /**
   * Before literal content, definitely not before a closing fence.
   *
   * ```markdown
   *   | {{
   * > | value
   *     ^
   *   | }}
   * ```
   */
  function contentStart(code: Code): State | undefined {
    return (
      initialSize
        ? factorySpace(
            effects,
            beforeContentChunk,
            types.linePrefix,
            initialSize + 1
          )
        : beforeContentChunk
    )(code)
  }

  /**
   * Before literal content, after optional prefix.
   *
   * ```markdown
   *   | {{
   * > | value
   *     ^
   *   | }}
   * ```
   */
  function beforeContentChunk(code: Code): State | undefined {
    if (code === codes.eof) {
      return after(code)
    }

    if (markdownLineEnding(code)) {
      return effects.attempt(
        nonLazyContinuation,
        beforeNonLazyContinuation,
        after
      )(code)
    }

    effects.enter(`${type}Value`)
    return contentChunk(code)
  }

  /**
   * In literal content.
   *
   * ```markdown
   *   | {{
   * > | value
   *      ^
   *   | }}
   * ```
   */
  function contentChunk(code: Code): State | undefined {
    if (code === codes.eof || markdownLineEnding(code)) {
      effects.exit(`${type}Value`)
      return beforeContentChunk(code)
    }

    effects.consume(code)
    return contentChunk
  }

  /**
   * After the fenced block.
   *
   * ```markdown
   *   | {{
   *   | value
   * > | }}
   *       ^
   * ```
   */
  function after(code: Code): State | undefined {
    effects.exit(type)
    return ok(code)
  }

  function tokenizeClosingFence(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
    assert(self.parser.constructs.disable.null, 'expected `disable.null`')
    /**
     * Before closing fence, at optional whitespace.
     *
     * ```markdown
     *   | {{
     *   | value
     * > | }}
     *     ^
     * ```
     */
    return factorySpace(
      effects,
      beforeSequenceClose,
      types.linePrefix,
      self.parser.constructs.disable.null.includes('codeIndented')
        ? undefined
        : constants.tabSize
    )

    /**
     * In closing fence, after optional whitespace, at sequence.
     *
     * ```markdown
     *   | {{
     *   | value
     * > | }}
     *     ^
     * ```
     */
    function beforeSequenceClose(code: Code): State | undefined {
      effects.enter(`${type}Fence`)
      return factoryClosingFence(
        effects,
        afterSequenceClose,
        nok,
        marker,
        sizeOpen,
        `${type}FenceSequence`
      )(code)
    }

    function afterSequenceClose(code: Code): State | undefined {
      effects.exit(`${type}Fence`)
      return ok(code)
    }
  }
}

function tokenizeNonLazyContinuation(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
  const self = this

  return start

  function start(code: Code): State | undefined {
    if (code === null) {
      return ok(code)
    }

    assert(markdownLineEnding(code), 'expected eol')
    effects.enter(types.lineEnding)
    effects.consume(code)
    effects.exit(types.lineEnding)
    return lineStart
  }

  function lineStart(code: Code): State | undefined {
    return self.parser.lazy[self.now().line] ? nok(code) : ok(code)
  }
}
