/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Event, InitialConstruct, ParseOptions } from '../types/index.js';
import { wholeDocument } from '../constructs/bundle.js';
import { createTokenizer } from '../kernel/create-tokenizer.js';
import { parse } from '../kernel/parse.js';
import { preprocess, type PreprocessOptions } from '../kernel/preprocess.js';

/** Run a reader query on its own text, with each line starting at a physical column. */
export function queryEvents(text: string, initial: InitialConstruct, options: queryEvents.Options = {}): Array<Event> {
  const { constructs = wholeDocument, cjkFriendly = true, target = 'editor', column = 0, preserveNUL = false } = options;
  const parser = parse({ constructs, cjkFriendly, target });
  const tokenizer = createTokenizer(parser, initial);
  return tokenizer.write(preprocess({ atDocumentStart: false, column, preserveNUL })(text, undefined, true));
}

export namespace queryEvents {
  export type Options = Pick<ParseOptions, 'constructs' | 'cjkFriendly' | 'target'> & Pick<PreprocessOptions, 'column' | 'preserveNUL'>;
}
