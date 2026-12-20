/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { IDisposable } from '@llvkagami/lifecycle';
import { Plugin, type PluginView } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { compositionState } from '../state/input.js';
import type { KagamiMD } from './editor.js';
import { type LayoutSubscription, observeLayout } from './layout.js';

let nextControlId = 0;

/** Live block control registered by a mounted block view. */
export interface WidgetControl {
  /** The button that owns expansion and the optional same-root ARIA reference. */
  element(): Element | null;
  /** An optional geometry anchor, independent of the owning button. */
  anchorElement?(): Element | null;
  /** Current document position, or undefined once the control loses its block. */
  pos(): number | undefined;
  /** The table axis and index currently owned by this handle, when applicable. */
  tableAxis?: () => { readonly axis: 'row' | 'column'; readonly index: number; } | undefined;
  /** Reflect expansion on the button. A collapsed button has no widget ARIA attributes. */
  setExpanded(expanded: boolean, controlsId?: string): void;
}

/** Handle returned to a block view upon registering one control. */
export interface RegisteredControl extends IDisposable {
  readonly id: number;
}

/** A registered control together with its connected button and current document position. */
interface OwnedControl {
  readonly control: WidgetControl;
  readonly element: Element;
  readonly pos: number;
}

/** Resolve an optional ID reference only within the button's own document or shadow root. */
function resolveSameRootControlsId(button: Element, controlsId?: string): string | undefined {
  if (!controlsId) return undefined;
  const root = button.getRootNode() as Document | ShadowRoot;
  return root.getElementById?.(controlsId) ? controlsId : undefined;
}

/** Reflect expansion on the button, omitting unavailable ID references and all idle widget attributes. */
export function syncControlExpanded(button: Element, expanded: boolean, controlsId?: string): void {
  if (expanded) {
    button.setAttribute('aria-expanded', 'true');
    const id = resolveSameRootControlsId(button, controlsId);
    if (id !== undefined) {
      button.setAttribute('aria-controls', id);
      return;
    }
  } else {
    button.removeAttribute('aria-expanded');
  }
  button.removeAttribute('aria-controls');
}

/** Copy a viewport rectangle into frozen JSON. Non-finite coordinates or negative extents raise RangeError. */
export function toRect(box: KagamiMD.Rect): KagamiMD.Rect {
  const { x, y, width, height } = box;
  if (
    !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || width < 0 ||
    !Number.isFinite(height) || height < 0
  ) {
    throw new RangeError('Expected finite viewport coordinates and nonnegative dimensions');
  }
  return Object.freeze({ x, y, width, height });
}

/** Measure a DOM element in layout-viewport CSS pixels, validating the result before publication. */
export function elementRect(element: Element): KagamiMD.Rect {
  return toRect(element.getBoundingClientRect());
}

/** Compare two nullable pure-JSON rectangles by value. */
export function sameRect(a: KagamiMD.Rect | null, b: KagamiMD.Rect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Coordinates one host widget with its mounted control or live trigger. */
export class WidgetController {
  private readonly controls = new Map<number, WidgetControl>();
  private activeWidget: KagamiMD.WidgetState | null = null;
  private expandedControlId: number | null = null;
  private requestedControlsId: string | undefined;
  private appliedControlsId: string | undefined;
  private lastAnchorRect: KagamiMD.Rect | null = null;
  private borrowedKeys: ReadonlySet<string> | null = null;
  private activeTriggerId: number | null = null;
  private widgetEpoch = 0;
  private focused = false;
  private view: EditorView | null = null;
  private pluginView: WidgetPluginView | null = null;
  private anchorScheduled = false;
  private destroyed = false;

  /** Bind registrations and events to this editor for the lifetime of its view. */
  constructor(private readonly editor: KagamiMD) {}

  /** Install the key handler and mount the editor's pointer, focus, and anchor observers. */
  plugin(): Plugin {
    return new Plugin({
      props: {
        handleKeyDown: (view, event) => this.handleKeyDown(view, event),
      },
      view: view => {
        this.view = view;
        this.pluginView = new WidgetPluginView(this, view, this.editor.dom);
        this.pluginView.update();
        return this.pluginView;
      },
    });
  }

  /** Register a control under a positive integer ID unique across editors and view attachments. */
  registerControl(control: WidgetControl): RegisteredControl {
    const id = ++nextControlId;
    this.controls.set(id, control);
    return {
      id,
      dispose: () => {
        if (!this.controls.delete(id) || this.expandedControlId !== id) return;
        this.clearWidget();
        control.setExpanded(false);
        this.fireAnchor(id, null);
      },
    };
  }

  /** Retire any live inline trigger before delivering a block control click to the host. */
  clickControl(event: KagamiMD.ControlClickEvent): void {
    if (this.destroyed || this.editor.isDisposed()) return;
    this.editor.triggers.retire();
    this.editor._onDidClickControl.fire(event);
  }

  /** Resolve a control without measuring its anchor. A detached or reparented button has no position. */
  resolveControlPos(controlId: number): number | undefined {
    return this.ownedControl(controlId)?.pos;
  }

  /** Resolve a live table handle's own axis and index together with its table position. */
  resolveTableControl(controlId: number): { readonly pos: number; readonly axis: 'row' | 'column'; readonly index: number; } | undefined {
    const owned = this.ownedControl(controlId);
    if (!owned) return undefined;
    const axis = owned.control.tableAxis?.();
    return axis && { pos: owned.pos, axis: axis.axis, index: axis.index };
  }

  /** Return the frozen effective state, retiring stale owners and omitting unavailable ARIA references. */
  getWidgetState(): KagamiMD.WidgetState | null {
    const widget = this.activeWidget;
    if (!widget || this.destroyed || this.editor.isDisposed()) return null;
    switch (widget.type) {
      case 'control': {
        const owned = this.ownedControl(widget.controlId);
        if (!owned || this.editor.isReadOnly()) {
          this.retireControl(widget.controlId);
          return null;
        }
        if (this.syncControlsId(owned, false)) this.storeWidget(widget);
        return this.activeWidget;
      }
      case 'trigger':
        if (this.editor.triggers.isTriggerLive(widget.triggerId)) return widget;
        this.clearWidget();
        return null;
    }
    widget satisfies never;
    return null;
  }

  /** Expand one owned control or bind to one live trigger, replacing the previous host widget. */
  setWidgetState(state: KagamiMD.WidgetState | null): void {
    this.widgetEpoch++;
    if (!state) {
      this.clearWidget();
      return;
    }
    switch (state.type) {
      case 'control': {
        if (!Number.isSafeInteger(state.controlId) || state.controlId <= 0) {
          this.clearWidget();
          return;
        }
        const owned = this.ownedControl(state.controlId);
        if (!owned || this.editor.isReadOnly()) {
          this.retireControl(state.controlId);
          return;
        }
        const opening = this.expandedControlId !== state.controlId;
        if (opening) this.clearWidget();
        this.expandedControlId = state.controlId;
        this.requestedControlsId = state.controlsId;
        this.syncControlsId(owned, true);
        this.borrowedKeys = state.keys ? normalizedChords(state.keys) : null;
        this.storeWidget(state);
        this.pluginView?.syncAnchorObservation(true);
        if (opening) this.lastAnchorRect = this.tryMeasureControl(owned.control);
        this.scheduleAnchorCheck();
        return;
      }
      case 'trigger':
        if (this.activeWidget?.type !== 'trigger' || this.activeWidget.triggerId !== state.triggerId) this.clearWidget();
        if (
          this.destroyed || !Number.isSafeInteger(state.triggerId) || state.triggerId <= 0 ||
          !this.editor.triggers.isTriggerLive(state.triggerId)
        ) {
          this.clearWidget();
          return;
        }
        this.borrowedKeys = state.keys ? normalizedChords(state.keys) : null;
        this.storeWidget(state);
        return;
    }
    state satisfies never;
  }

  /** A committed trigger transition synchronously expires only the widget belonging to the old occurrence. */
  onTriggerChanged(triggerId: number | null): void {
    this.activeTriggerId = triggerId;
    if (this.activeWidget?.type === 'trigger' && this.activeWidget.triggerId !== this.activeTriggerId) this.clearWidget();
  }

  /** Entering read-only mode releases every borrowed key and reports the loss of an expanded control once. */
  onReadOnlyChanged(readOnly: boolean): void {
    if (!readOnly) return;
    const id = this.expandedControlId;
    this.clearWidget();
    if (id !== null) this.fireAnchor(id, null);
  }

  /** Called by `WidgetPluginView` when the view updates or layout/scroll changes. */
  scheduleAnchorCheck(): void {
    if (this.destroyed || this.expandedControlId === null || this.anchorScheduled) return;
    this.anchorScheduled = true;
    queueMicrotask(() => {
      this.anchorScheduled = false;
      if (!this.destroyed) {
        this.checkExpandedAnchor();
      }
    });
  }

  /** A primary pointer press inside the editor ends any active inline trigger. */
  onPointerDown(event: PointerEvent): void {
    if (this.destroyed || this.editor.isDisposed() || event.button !== 0) return;
    this.editor.triggers.retire();
  }

  /** Called by `WidgetPluginView` when editor focus changes. */
  syncFocus(nextFocused: boolean): void {
    if (this.destroyed || this.editor.isDisposed()) return;
    if (nextFocused === this.focused) return;
    this.focused = nextFocused;
    this.editor._onDidChangeFocus.fire(Object.freeze({ focused: nextFocused }));
  }

  /** Detach the mounted plugin view reference on teardown. */
  detach(pluginView: WidgetPluginView): void {
    if (this.pluginView === pluginView) {
      this.pluginView = null;
      this.view = null;
    }
  }

  /** Release the host widget, registered controls, and bound listeners on editor teardown. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearWidget();
    this.controls.clear();
    this.pluginView?.destroy();
  }

  /** Resolve ownership from registration, DOM containment, and position, independently of visibility or geometry. */
  private ownedControl(id: number): OwnedControl | undefined {
    if (this.destroyed || this.editor.isDisposed() || !Number.isSafeInteger(id) || id <= 0) return undefined;
    const control = this.controls.get(id);
    const element = control?.element();
    if (!control || !element?.isConnected || !this.view?.dom.contains(element)) return undefined;
    const pos = control.pos();
    return pos === undefined ? undefined : { control, element, pos };
  }

  /** Stop observing and collapse the current owner before any loss event can run host code. */
  private clearWidget(): void {
    const control = this.expandedControlId === null ? undefined : this.controls.get(this.expandedControlId);
    this.activeWidget = null;
    this.borrowedKeys = null;
    this.expandedControlId = null;
    this.requestedControlsId = undefined;
    this.appliedControlsId = undefined;
    this.lastAnchorRect = null;
    this.pluginView?.syncAnchorObservation(false);
    control?.setExpanded(false);
  }

  /** Report a missing owner after dropping the widget and its borrowed keys. */
  private retireControl(id: number): void {
    this.clearWidget();
    this.fireAnchor(id, null);
  }

  /** Synchronously resolve same-root `aria-controls` and update the button when it changes. */
  private syncControlsId(owned: OwnedControl, force: boolean): boolean {
    const next = resolveSameRootControlsId(owned.element, this.requestedControlsId);
    if (!force && next === this.appliedControlsId) return false;
    this.appliedControlsId = next;
    owned.control.setExpanded(true, next);
    return true;
  }

  /** Freeze the effective declaration for the live owner without mutating host-supplied keys. */
  private storeWidget(owner: KagamiMD.WidgetState): void {
    const keys = owner.keys === undefined ? {} : { keys: Object.freeze([...owner.keys]) };
    switch (owner.type) {
      case 'control': {
        const controls = this.appliedControlsId === undefined ? {} : { controlsId: this.appliedControlsId };
        this.activeWidget = Object.freeze({ type: 'control', controlId: owner.controlId, ...controls, ...keys });
        return;
      }
      case 'trigger':
        this.activeWidget = Object.freeze({ type: 'trigger', triggerId: owner.triggerId, ...keys });
        return;
    }
    owner satisfies never;
  }

  /** Intercept a borrowed chord only for its current owner, leaving composing and unclaimed keys alone. */
  private handleKeyDown(view: EditorView, event: KeyboardEvent): boolean {
    const borrowed = this.borrowedKeys;
    if (!borrowed?.size || !view.editable || view.isDestroyed || this.editor.isReadOnly()) return false;
    if (event.isComposing || event.keyCode === 229 || view.composing || compositionState(view.state)?.isComposing) return false;
    const widget = this.getWidgetState();
    if (!widget || !borrowed.has(keyboardEventChord(event))) return false;
    event.preventDefault();
    const keyInfo = {
      key: event.key,
      code: event.code,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
    };
    switch (widget.type) {
      case 'control':
        this.editor._onDidInterceptKey.fire(Object.freeze({
          type: 'control',
          controlId: widget.controlId,
          ...keyInfo,
        }));
        return true;
      case 'trigger':
        this.editor._onDidInterceptKey.fire(Object.freeze({
          type: 'trigger',
          triggerId: widget.triggerId,
          ...keyInfo,
        }));
        return true;
    }
    widget satisfies never;
    return false;
  }

  /** An unavailable anchor has no new rectangle. Its button can still own a widget. */
  private tryMeasureControl(control: WidgetControl): KagamiMD.Rect | null {
    try {
      const target = control.anchorElement ? control.anchorElement() : control.element();
      if (!target?.isConnected || !this.view?.dom.contains(target)) return null;
      return elementRect(target);
    } catch {
      return null;
    }
  }

  /** Retire a lost control or publish a changed, measurable rectangle for the current owner. */
  private checkExpandedAnchor(): void {
    const id = this.expandedControlId;
    if (id === null) return;
    const owned = this.ownedControl(id);
    if (!owned || this.editor.isReadOnly()) {
      this.retireControl(id);
      return;
    }
    if (this.activeWidget && this.syncControlsId(owned, false)) this.storeWidget(this.activeWidget);
    const nextRect = this.tryMeasureControl(owned.control);
    if (!nextRect || sameRect(this.lastAnchorRect, nextRect)) return;
    this.lastAnchorRect = nextRect;
    this.fireAnchor(id, nextRect);
  }

  /** Deliver geometry and retirement only while the originating widget declaration has not been replaced. */
  private fireAnchor(controlId: number, rect: KagamiMD.Rect | null): void {
    const epoch = this.widgetEpoch;
    queueMicrotask(() => {
      if (!this.destroyed && !this.editor.isDisposed() && this.widgetEpoch === epoch) {
        this.editor._onDidChangeAnchor.fire(Object.freeze({ controlId, rect }));
      }
    });
  }
}

/** Own the view listeners and observe geometry only while a control is expanded. */
class WidgetPluginView implements PluginView {
  private document: Document;
  private win: Window | null;
  private viewport: VisualViewport | null;
  private layout: LayoutSubscription | null = null;
  private observingAnchor = false;
  private destroyed = false;

  /** Track pointer and focus changes on the editor's fixed roots. */
  constructor(
    private readonly controller: WidgetController,
    private readonly view: EditorView,
    private readonly editorRoot: HTMLElement,
  ) {
    this.document = view.dom.ownerDocument;
    this.win = this.document.defaultView;
    this.viewport = this.win?.visualViewport ?? null;
    this.attachCoreListeners(true);
  }

  /** Retain textbox semantics and follow the editable root when its display environment changes. */
  update(): void {
    const dom = this.view.dom;
    if (dom.getAttribute('role') !== 'textbox') dom.setAttribute('role', 'textbox');
    if (dom.getAttribute('aria-multiline') !== 'true') dom.setAttribute('aria-multiline', 'true');
    const document = dom.ownerDocument;
    const win = document.defaultView;
    const viewport = win?.visualViewport ?? null;
    if (document !== this.document || win !== this.win || viewport !== this.viewport) {
      const wasObserving = this.observingAnchor;
      this.syncAnchorObservation(false);
      this.document = document;
      this.win = win;
      this.viewport = viewport;
      this.syncAnchorObservation(wasObserving);
    }
    this.controller.syncFocus(this.view.hasFocus());
    if (this.observingAnchor) {
      this.controller.scheduleAnchorCheck();
    }
  }

  /** Bind or release the exact layout, scroll, and visual-viewport sources for the expanded control. */
  syncAnchorObservation(active: boolean): void {
    if (this.destroyed || this.observingAnchor === active) return;
    this.observingAnchor = active;
    if (active) {
      this.layout = observeLayout(this.view.dom, this.onAnchorInvalidated);
      this.document.addEventListener('scroll', this.onAnchorInvalidated, true);
      this.win?.addEventListener('resize', this.onAnchorInvalidated);
      this.viewport?.addEventListener('resize', this.onAnchorInvalidated);
      this.viewport?.addEventListener('scroll', this.onAnchorInvalidated);
    } else {
      this.layout?.destroy();
      this.layout = null;
      this.document.removeEventListener('scroll', this.onAnchorInvalidated, true);
      this.win?.removeEventListener('resize', this.onAnchorInvalidated);
      this.viewport?.removeEventListener('resize', this.onAnchorInvalidated);
      this.viewport?.removeEventListener('scroll', this.onAnchorInvalidated);
    }
  }

  /** Release observation before marking the view destroyed so all listener removals run. */
  destroy(): void {
    if (this.destroyed) return;
    this.syncAnchorObservation(false);
    this.destroyed = true;
    this.attachCoreListeners(false);
    this.controller.detach(this);
  }

  /** Bind or release pointer and focus events on the same editor elements across adoption. */
  private attachCoreListeners(add: boolean): void {
    const root = this.editorRoot;
    if (add) {
      root.addEventListener('pointerdown', this.onPointerDown, true);
      this.view.dom.addEventListener('focus', this.onFocus);
      this.view.dom.addEventListener('blur', this.onBlur);
    } else {
      root.removeEventListener('pointerdown', this.onPointerDown, true);
      this.view.dom.removeEventListener('focus', this.onFocus);
      this.view.dom.removeEventListener('blur', this.onBlur);
    }
  }

  /** Coalesce display changes into the next anchor check. */
  private readonly onAnchorInvalidated = (): void => {
    this.controller.scheduleAnchorCheck();
  };

  /** Retire an active inline trigger when a primary pointer presses inside the editor. */
  private readonly onPointerDown = (event: Event): void => {
    this.controller.onPointerDown(event as PointerEvent);
  };

  /** Report focus entering the editable root. */
  private readonly onFocus = (): void => {
    this.controller.syncFocus(true);
  };

  /** Report focus leaving the editable root while preserving a host widget's ownership. */
  private readonly onBlur = (): void => {
    this.controller.syncFocus(false);
  };
}

/** Normalize declared chord sets into Ctrl, Alt, Shift, Meta order, dropping malformed modifiers or keys. */
function normalizedChords(chords: readonly string[]): ReadonlySet<string> {
  const result = new Set<string>();
  for (const chord of chords) {
    // A final plus can be the key itself, as in "+" and "Shift++". "Ctrl+" has no key.
    const parts = chord.split(/\+(?!$)/);
    const key = parts.pop()!;
    if (!key || (key !== '+' && key.includes('+'))) continue;
    const modifiers = ['Ctrl', 'Alt', 'Shift', 'Meta'].filter(modifier => parts.includes(modifier));
    if (modifiers.length !== parts.length) continue;
    result.add([...modifiers, key].join('+'));
  }
  return result;
}

/** Format the logical key reported by the current keyboard layout with its exact modifier flags. */
function keyboardEventChord(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey) parts.push('Meta');
  parts.push(event.key);
  return parts.join('+');
}

/** No-op disposable helper re-exported for callers registering controls without an editor. */
export const unregisteredControl: RegisteredControl = {
  id: 0,
  /** An unmounted control has no registration to release. */
  dispose() {},
};
