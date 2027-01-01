/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import type { PluginView } from 'prosemirror-state';
import { Decoration, type DecorationSet, type EditorView } from 'prosemirror-view';
import { compositionState } from '../state/input.js';
import type { Highlighter } from './highlight.js';

type ReadColors = (highlighter: Highlighter, signal: AbortSignal) => Promise<readonly Highlighter.Token[]>;

/** The view reports just the bodies that appear, change or disappear.
 * Independent grammars can finish in any order. Publish once per turn outside IME. */
export class HighlightView<Key> implements PluginView {
  private readonly added = new Map<Key, ReadColors>();
  private readonly pending = new Map<Key, AbortController>();
  private readonly ready = new Map<Key, readonly Highlighter.Token[]>();
  private destroyed = false;
  private queued = false;

  constructor(
    private readonly view: EditorView,
    private readonly highlighter: Highlighter,
    private readonly publish: (results: ReadonlyMap<Key, readonly Highlighter.Token[]>) => void,
  ) {
    view.dom.addEventListener('compositionend', this.end);
  }

  /** Start after ProseMirror finishes updating all the node views. */
  request(key: Key, read: ReadColors): void {
    this.cancel(key);
    this.added.set(key, read);
  }

  /** A body can disappear before starting, while loading, or during composition. */
  cancel(key: Key): void {
    this.added.delete(key);
    this.pending.get(key)?.abort();
    this.pending.delete(key);
    this.ready.delete(key);
  }

  update(): void {
    if (this.destroyed || this.view.isDestroyed || this.composing) return;
    for (const [key, read] of this.added) {
      const controller = new AbortController();
      this.pending.set(key, controller);
      const request = read(this.highlighter, controller.signal).catch(() => []);
      void request.then(tokens => {
        if (controller.signal.aborted) return;
        this.pending.delete(key);
        this.ready.set(key, tokens);
        this.schedule();
      });
    }
    this.added.clear();
    if (this.ready.size) this.schedule();
  }

  /** A native composition may finish without producing a transaction. */
  private readonly end = (): void => {
    queueMicrotask(() => this.update());
  };

  /** Both ProseMirror and the editor's composition session must have finished. */
  private get composing(): boolean {
    return this.view.composing || compositionState(this.view.state)?.isComposing === true;
  }

  /** A result that arrived during composition can still belong to the final body. */
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (this.destroyed || this.view.isDestroyed || this.composing || !this.ready.size) return;
      const results = new Map(this.ready);
      this.ready.clear();
      this.publish(results);
    });
  }

  /** Outstanding callbacks cannot dispatch into a replacement view. */
  destroy(): void {
    this.destroyed = true;
    this.added.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.ready.clear();
    this.view.dom.removeEventListener('compositionend', this.end);
  }
}

/** Merge a body's ordered token spans with its mapped colors. A change at the
 * start of a multiline comment can also change the colors at the far end. */
export class TokenColors {
  private readonly added: Decoration[] = [];
  private readonly removed: Decoration[] = [];

  constructor(private readonly previous: DecorationSet, private readonly className: string) {}

  /** Both sets of spans are disjoint within a body. Leave exact matches in place. */
  paint(from: number, to: number, owner: string | number | null, tokens: readonly Highlighter.Token[]): void {
    const old = this.previous.find(from, to);
    let index = 0;
    for (const token of tokens) {
      const start = from + token.from;
      const end = from + token.to;
      if (start < from || end <= start || end > to) continue;
      while (index < old.length && old[index].from < start) this.removed.push(old[index++]);
      const span = old[index];
      if (span && span.from === start && span.to === end && span.spec.token.style === token.style && span.spec.owner === owner) {
        index++;
        continue;
      }
      // Token identity keeps a repeated word from borrowing the next word's DOM.
      this.added.push(Decoration.inline(start, end, { class: this.className, style: token.style }, { owner, token }));
    }
    for (; index < old.length; index++) this.removed.push(old[index]);
  }

  /** Retire only colors that no longer belong to a visible body in this field. */
  clear(from: number, to: number, stale: (span: Decoration) => boolean): void {
    for (const span of this.previous.find(from, to)) if (stale(span)) this.removed.push(span);
  }

  apply(doc: Node): DecorationSet {
    return this.previous.remove(this.removed).add(doc, this.added);
  }
}
