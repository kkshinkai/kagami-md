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
import {factoryFencedBody} from '../shared/fenced-body.js'
import {markdownLineEnding} from '../../kernel/utils/character/index.js'
import {codes, types} from '../../kernel/utils/symbol/index.js'

export const expressionFlow: Construct = {
  tokenize: tokenizeExpressionFenced,
  concrete: true,
  name: 'expressionFlow'
}

function tokenizeExpressionFenced(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
  const self = this
  const tail = self.events[self.events.length - 1]
  const initialSize =
    tail && tail[1].type === types.linePrefix
      ? tail[2].sliceSerialize(tail[1], true).length
      : 0
  let sizeOpen = 0

  return start

  /**
   * Start of expression.
   *
   * ```markdown
   * > | {{
   *     ^
   *   | value
   *   | }}
   * ```
   */
  function start(code: Code): State | undefined {
    assert(code === codes.leftCurlyBrace, 'expected `{`')
    effects.enter('expressionFlow')
    effects.enter('expressionFlowFence')
    effects.enter('expressionFlowFenceSequence')
    return sequenceOpen(code)
  }

  /**
   * In opening fence sequence.
   *
   * ```markdown
   * > | {{
   *      ^
   *   | value
   *   | }}
   * ```
   */
  function sequenceOpen(code: Code): State | undefined {
    if (code === codes.leftCurlyBrace) {
      effects.consume(code)
      sizeOpen++
      return sequenceOpen
    }

    if (sizeOpen < 2) {
      return nok(code)
    }

    effects.exit('expressionFlowFenceSequence')
    return factorySpace(effects, afterOpening, types.whitespace)(code)
  }

  /**
   * After the opener, only whitespace may precede the line ending.
   * A line such as `{{value}}` belongs to the inline reader.
   */
  function afterOpening(code: Code): State | undefined {
    if (code !== codes.eof && !markdownLineEnding(code)) {
      return nok(code)
    }

    effects.exit('expressionFlowFence')

    return factoryFencedBody.call(self, effects, ok, 'expressionFlow', sizeOpen, initialSize)(code)
  }
}

export const flow = {[codes.leftCurlyBrace]: expressionFlow}

declare module '../../types/index.js' {
  interface TokenTypeMap {
    expressionFlow: 'expressionFlow'
    expressionFlowFence: 'expressionFlowFence'
    expressionFlowFenceSequence: 'expressionFlowFenceSequence'
    expressionFlowValue: 'expressionFlowValue'
  }
}
