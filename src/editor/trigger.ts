/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { isHistoryTransaction } from 'prosemirror-history';
import { type EditorState, Plugin, PluginKey, type PluginView, TextSelection, type Transaction } from 'prosemirror-state';
import { type Mapping, ReplaceStep } from 'prosemirror-transform';
import type { EditorView } from 'prosemirror-view';
import { isFormattingTransaction } from '../schema/format.js';
import type { EditorLoc } from '../source/index.js';
import { isolateHistory, restoringHistory } from '../state/history.js';
import { compositionCommit, compositionState } from '../state/input.js';
import type { KagamiMD } from './editor.js';
import { sameRect, toRect } from './widget.js';

let nextTriggerId = 0;

/** Positions address the current document. Features may add their own trigger data. */
export interface TriggerPrompt {
  readonly query: string;
  readonly from: number;
  readonly to: number;
  readonly openerLength: number;
}

/** Syntax recognition, parser-validated replacement, and pure-JSON publication for one inline trigger. */
export interface TriggerSource<P extends TriggerPrompt = TriggerPrompt> {
  readonly type: 'tag' | 'wikilink' | 'callout';
  /** Recognize a prompt at the caret, or return null. */
  match(state: EditorState): P | null;
  /** Validate the host choice and spell the replacement text, or return null. */
  apply(value: string, prompt: P, state: EditorState): string | null;
  /** Compare the syntax-specific parts of two prompts. */
  same(a: P, b: P): boolean;
  /** Describe this occurrence using only JSON values. */
  snapshot(id: number, prompt: P, rect: KagamiMD.Rect): KagamiMD.Trigger;
}

/** A single occurrence and its latest recognized prompt within one state. */
interface ActiveTrigger {
  readonly serial: number;
  readonly source: TriggerSource<TriggerPrompt>;
  readonly prompt: TriggerPrompt;
}

/** Persistent local occurrence counter and prompt for one attachment. */
interface TriggerState {
  readonly serial: number;
  readonly active: ActiveTrigger | null;
}

/** Explicitly end the session without changing content or selection. */
type TriggerMeta = { readonly kind: 'clear'; };

const triggerKey = new PluginKey<TriggerState>('inline-triggers');

/** View-owned inline syntax trigger tracker, geometry publisher, and parser-checked applier. */
export class TriggerController {
  private view: TriggerPluginView | null = null;
  private boundSerial = 0;
  private boundTriggerId = 0;
  private lastWidgetTriggerId: number | null = null;

  /** Bind the syntax sources and public events to one editor attachment. */
  constructor(private readonly editor: KagamiMD) {}

  /** Create the ProseMirror plugin tracking active triggers for the given syntax sources. */
  plugin(sources: readonly TriggerSource<TriggerPrompt>[]): Plugin<TriggerState> {
    return new Plugin<TriggerState>({
      key: triggerKey,
      state: {
        init: () => ({ serial: 0, active: null }),
        apply: (tr, previous, _old, state) => reconcileTrigger(tr, previous, state, sources),
      },
      props: {
        /** Retire the prompt before allowing the editor's normal paste handling. */
        handlePaste(view) {
          clearTrigger(view);
          return false;
        },
        /** Retire the prompt before allowing the editor's normal drop handling. */
        handleDrop(view) {
          clearTrigger(view);
          return false;
        },
      },
      view: view => {
        const pluginView = new TriggerPluginView(this, view);
        this.view = pluginView;
        pluginView.update();
        return pluginView;
      },
    });
  }

  /** The currently active trigger snapshot, or `null` when none is active or the view is disconnected. */
  getTrigger(): KagamiMD.Trigger | null {
    return this.view?.read() ?? null;
  }

  /** Bind a shared positive integer ID once per committed occurrence on the mounted view. */
  currentActive(view: EditorView): { readonly id: number; readonly active: ActiveTrigger; } | null {
    const active = triggerKey.getState(view.state)?.active;
    if (!active) return null;
    if (active.serial !== this.boundSerial) {
      this.boundSerial = active.serial;
      this.boundTriggerId = ++nextTriggerId;
    }
    return { id: this.boundTriggerId, active };
  }

  /** Apply a parser-validated replacement for the given trigger ID, isolating its history event. */
  applyTrigger(triggerId: number, value: string): boolean {
    if (!Number.isSafeInteger(triggerId) || triggerId <= 0) return false;
    const view = this.view?.view;
    if (!view || !this.isLive(view)) return false;
    const current = this.currentActive(view);
    if (!current || current.id !== triggerId) return false;
    const { active } = current;
    const state = view.state;
    const prompt = active.source.match(state);
    if (!prompt || prompt.from !== active.prompt.from || !sameTriggerPrompt(active.source, prompt, active.prompt)) {
      return false;
    }
    const replacement = active.source.apply(value, prompt, state);
    if (replacement === null) return false;
    return this.editor.state.runCommand((currentState, dispatch) => {
      if (dispatch) {
        const transaction = isolateHistory(currentState.tr).insertText(replacement, prompt.from, prompt.to);
        transaction.setSelection(TextSelection.create(transaction.doc, prompt.from + replacement.length));
        const meta: TriggerMeta = { kind: 'clear' };
        dispatch(transaction.setMeta(triggerKey, meta).scrollIntoView());
      }
      return true;
    });
  }

  /** Only a connected, editable view outside composition can expose or consume a session. */
  isLive(view: EditorView): boolean {
    return !this.editor.isDisposed() && !this.editor.isReadOnly() && available(view) && view.dom.isConnected;
  }

  /** Verify the current occurrence without measuring the caret. */
  isTriggerLive(triggerId: number): boolean {
    if (!Number.isSafeInteger(triggerId) || triggerId <= 0) return false;
    const view = this.view?.view;
    return !!view && this.isLive(view) && this.currentActive(view)?.id === triggerId;
  }

  /** Dismiss just the named live occurrence in a zero-step transaction. */
  dismissTrigger(triggerId: number): boolean {
    if (!Number.isSafeInteger(triggerId) || triggerId <= 0) return false;
    const view = this.view?.view;
    if (!view || !this.isLive(view) || this.currentActive(view)?.id !== triggerId) return false;
    view.dispatch(view.state.tr.setMeta(triggerKey, { kind: 'clear' } satisfies TriggerMeta));
    return true;
  }

  /** Retire even a disconnected or read-only session. The committed update releases its capture and publishes null. */
  retire(): void {
    const view = this.view?.view;
    if (view) clearTrigger(view);
  }

  /** Notify the widget controller synchronously, once per committed change of owner. */
  syncWidget(triggerId: number | null): void {
    if (triggerId === this.lastWidgetTriggerId) return;
    this.lastWidgetTriggerId = triggerId;
    this.editor.widgets.onTriggerChanged(triggerId);
  }

  /** Detach the mounted plugin view reference when destroyed. */
  detach(pluginView: TriggerPluginView): void {
    if (this.view === pluginView) {
      this.view = null;
    }
  }

  /** Publish a trigger snapshot change to listeners when the editor is still alive. */
  publish(snapshot: KagamiMD.Trigger | null): void {
    if (!this.editor.isDisposed()) {
      this.editor._onDidChangeTrigger.fire(snapshot);
    }
  }
}

/** Publish committed session changes and observe caret geometry in the mounted document. */
class TriggerPluginView implements PluginView {
  private document: Document;
  private win: Window | null;
  private viewport: VisualViewport | null;
  private published: KagamiMD.Trigger | null = null;
  private scheduled = false;
  private destroyed = false;

  /** Bind geometry invalidation to this view's initial window and viewport. */
  constructor(
    private readonly controller: TriggerController,
    readonly view: EditorView,
  ) {
    this.document = view.dom.ownerDocument;
    this.win = this.document.defaultView;
    this.viewport = this.win?.visualViewport ?? null;
    this.listen(true);
  }

  /** Measure the active caret only while its session is available to commands. */
  read(): KagamiMD.Trigger | null {
    if (this.destroyed || !this.controller.isLive(this.view)) return null;
    const current = this.controller.currentActive(this.view);
    if (!current) return null;
    return measureSnapshot(this.view, current.id, current.active);
  }

  /** Expire any previous widget synchronously, then coalesce publication of the new caret geometry. */
  update(): void {
    const document = this.view.dom.ownerDocument;
    const win = document.defaultView;
    const viewport = win?.visualViewport ?? null;
    if (document !== this.document || win !== this.win || viewport !== this.viewport) {
      this.listen(false);
      this.document = document;
      this.win = win;
      this.viewport = viewport;
      this.listen(true);
    }
    const current = this.controller.currentActive(this.view);
    this.controller.syncWidget(current && this.controller.isLive(this.view) ? current.id : null);
    this.schedule();
  }

  /** Release the committed owner and remove listeners from the exact targets used at registration. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.controller.syncWidget(null);
    this.controller.detach(this);
    this.listen(false);
    this.published = null;
  }

  /** Listen for changes to layout-viewport coordinates and visual-viewport scrolling or resizing. */
  private listen(add: boolean): void {
    if (add) {
      this.win?.addEventListener('resize', this.schedule);
      this.document.addEventListener('scroll', this.schedule, true);
      this.viewport?.addEventListener('resize', this.schedule);
      this.viewport?.addEventListener('scroll', this.schedule);
    } else {
      this.win?.removeEventListener('resize', this.schedule);
      this.document.removeEventListener('scroll', this.schedule, true);
      this.viewport?.removeEventListener('resize', this.schedule);
      this.viewport?.removeEventListener('scroll', this.schedule);
    }
  }

  /** Publish at most once per microtask after state and layout changes settle. */
  private readonly schedule = (): void => {
    if (this.scheduled || this.destroyed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.destroyed) {
        this.syncPublished();
      }
    });
  };

  /** Notify listeners when the current public trigger differs from the last published value. */
  private syncPublished(): void {
    const next = this.read();
    if (sameSnapshot(this.published, next)) return;
    this.published = next;
    this.controller.publish(next);
  }
}

/** Freeze a pure-JSON trigger range for public snapshots. */
export function triggerRange(from: number, to: number): KagamiMD.EditorRange {
  return Object.freeze({ from: from as EditorLoc, to: to as EditorLoc });
}

/** Clear an existing session, even when the view has already lost interactive availability. */
function clearTrigger(view: EditorView): void {
  if (view.isDestroyed || !triggerKey.getState(view.state)?.active) return;
  const meta: TriggerMeta = { kind: 'clear' };
  view.dispatch(view.state.tr.setMeta(triggerKey, meta));
}

/** The native view accepts interactive commands only while editable and outside composition. */
function available(view: EditorView): boolean {
  return !view.isDestroyed && view.editable && !view.composing && !compositionState(view.state)?.isComposing;
}

/** Check the query and syntax-specific fields before replacing a recognized prompt. */
function sameTriggerPrompt(
  source: TriggerSource<TriggerPrompt>,
  a: TriggerPrompt,
  b: TriggerPrompt,
): boolean {
  return a.query === b.query && source.same(a, b);
}

/** Text insertion or a settled composition can open a trigger session. */
function startsPrompt(transaction: Transaction): boolean {
  if (transaction.getMeta(compositionCommit)) return true;
  return transaction.docChanged && !isHistoryTransaction(transaction) && !isFormattingTransaction(transaction) &&
    !transaction.getMeta('appendedTransaction') && transaction.getMeta('addToHistory') !== false &&
    !['paste', 'drop'].includes(transaction.getMeta('uiEvent')) && transaction.steps.some(step =>
      step instanceof ReplaceStep && !step.slice.openStart && !step.slice.openEnd && step.slice.content.size > 0 &&
      step.slice.content.content.every(node => node.isText)
    );
}

/** Map the original opening characters, retiring the occurrence if a step changes or splits them. */
function mapOpener(prompt: TriggerPrompt, mapping: Mapping): number | null {
  let from = prompt.from;
  let to = from + prompt.openerLength;
  for (const step of mapping.maps) {
    let intact = true;
    step.forEach((oldStart, oldEnd) => {
      // A zero-width insertion satisfies both inequalities only strictly inside the opener.
      if (oldStart < to && oldEnd > from) intact = false;
    });
    if (!intact) return null;
    from = step.map(from, 1);
    to = step.map(to, -1);
  }
  return from;
}

/** Reconcile an immutable trigger field. Speculative applications neither allocate global IDs nor notify the view. */
function reconcileTrigger(
  transaction: Transaction,
  previous: TriggerState,
  state: EditorState,
  sources: readonly TriggerSource<TriggerPrompt>[],
): TriggerState {
  const meta = transaction.getMeta(triggerKey) as TriggerMeta | undefined;
  if (meta?.kind === 'clear' || compositionState(state)?.isComposing || restoringHistory([transaction])) {
    return previous.active ? { serial: previous.serial, active: null } : previous;
  }
  if (!(transaction.docChanged || transaction.selectionSet || transaction.getMeta(compositionCommit))) {
    return previous;
  }
  const mappedOpener = previous.active ? mapOpener(previous.active.prompt, transaction.mapping) : null;
  const started = startsPrompt(transaction);
  if (mappedOpener !== null || started) {
    // The highest-priority matching source owns the caret, including when it displaces an old prompt.
    for (let index = sources.length - 1; index >= 0; index--) {
      const source = sources[index]!;
      const prompt = source.match(state);
      if (!prompt) continue;
      if (previous.active?.source === source && mappedOpener === prompt.from) {
        return { serial: previous.serial, active: { serial: previous.active.serial, source, prompt } };
      }
      if (started) {
        const serial = previous.serial + 1;
        return { serial, active: { serial, source, prompt } };
      }
      break;
    }
  }
  return previous.active ? { serial: previous.serial, active: null } : previous;
}

/** Measure the recognized opener in layout-viewport CSS pixels and freeze its wire representation. */
function measureSnapshot(view: EditorView, id: number, active: ActiveTrigger): KagamiMD.Trigger {
  const caret = view.coordsAtPos(active.prompt.from);
  const rect = toRect({
    x: caret.left,
    y: caret.top,
    width: caret.right - caret.left,
    height: caret.bottom - caret.top,
  });
  return Object.freeze(active.source.snapshot(id, active.prompt, rect));
}

/** Compare every published field, including the embedded and aliased forms of a wikilink. */
function sameSnapshot(a: KagamiMD.Trigger | null, b: KagamiMD.Trigger | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.type !== b.type || a.id !== b.id || a.query !== b.query) return false;
  if (a.range.from !== b.range.from || a.range.to !== b.range.to) return false;
  if (!sameRect(a.rect, b.rect)) return false;
  if (a.type === 'wikilink' && b.type === 'wikilink') {
    return a.embed === b.embed && a.alias === b.alias;
  }
  return true;
}
