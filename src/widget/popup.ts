/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable } from '@llvkagami/lifecycle';

/** Space kept between a popup and its anchor. */
const gap = 6;
/** Space kept between a popup and the viewport's edge. */
const margin = 8;

/** The visible part of the layout viewport, in CSS pixels. */
interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** The anchor, constrained popup size and visible viewport used for placement. */
interface Measurement {
  readonly anchor: Popup.Rect;
  readonly width: number;
  readonly height: number;
  readonly bounds: Bounds;
}

/** The position chosen for a popup. */
interface Position {
  readonly side: Popup.Side;
  readonly left: number;
  readonly top: number;
}

/** Recognizes DOM nodes from the popup's document and other realms. @internal */
export function isNode(value: unknown): value is Node {
  return value != null && typeof (value as Node).nodeType === 'number';
}

/** Recognizes elements without depending on a window's Element constructor. @internal */
export function isElement(value: unknown): value is Element {
  return isNode(value) && value.nodeType === 1;
}

/** Whether an element exposes the browser focus operation. */
function isFocusable(value: unknown): value is HTMLElement {
  return isElement(value) && typeof (value as HTMLElement).focus === 'function';
}

/** Finds the focused descendant in the opener's tree, following nested shadow focus. */
function activeElement(node: Node, document: Document): Element | null {
  const root = node.getRootNode() as Document | ShadowRoot;
  let active = root.activeElement ?? document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

/**
 * Floating container mounted beside a measured viewport rectangle or live DOM element.
 * Places itself on the first side with room, reclamps across viewport scroll and resize,
 * and restores focus to its opener or fallback target when dismissed.
 */
export class Popup extends AbstractDisposable {
  public readonly element: HTMLElement;
  public readonly controlsId: string | undefined;

  private readonly _onDidClose = this._register(new Emitter<Popup.CloseReason>());
  /** Fired once when the popup closes for any reason. */
  public get onDidClose(): Event<Popup.CloseReason> { return this._onDidClose.event; }

  private readonly _onDidKeyDown = this._register(new Emitter<KeyboardEvent>());
  /** Unconsumed non-composing keystrokes bubbling out of the popup content. */
  public get onDidKeyDown(): Event<KeyboardEvent> { return this._onDidKeyDown.event; }

  private readonly _options: Popup.Options;
  private readonly _content: Popup.IContent | null;
  private readonly _anchorElement: Element | null;
  private readonly _document: Document;
  private readonly _window: Window | null;
  private readonly _viewport: VisualViewport | null;
  private readonly _opener: Element | null;
  private _anchorRect: Popup.Rect | null;
  private _hadRect: boolean;
  private _open = true;
  private _composing = false;

  public constructor(content: HTMLElement | Popup.IContent, options: Popup.Options = {}) {
    super();
    this._options = options;
    const contentElement = isElement(content) ? content : content.element;
    this._content = isElement(content) ? null : content;
    this.controlsId = contentElement.id || undefined;
    this._anchorElement = options.anchorElement ?? null;
    this._anchorRect = options.anchorRect ?? null;
    this._hadRect = this._anchorRect !== null;

    const container = options.container ?? contentElement.ownerDocument.body;
    this._document = container.ownerDocument;
    this._window = this._document.defaultView;
    this._viewport = this._window?.visualViewport ?? null;
    const focusRoot = this._anchorElement ?? container;
    this._opener = options.opener === undefined ? activeElement(focusRoot, this._document) : options.opener;

    this.element = this._document.createElement('div');
    this.element.className = 'kagami-popup';
    this.element.append(contentElement);
    container.append(this.element);

    this.element.addEventListener('compositionstart', this._onCompositionChange);
    this.element.addEventListener('compositionend', this._onCompositionChange);
    this.element.addEventListener('keydown', this._onKeyDown);
    if (options.dismiss !== false) {
      this._document.addEventListener('pointerdown', this._onPointerDown, true);
    }
    this._window?.addEventListener('scroll', this._onViewportChange, true);
    this._window?.addEventListener('resize', this._onViewportChange);
    this._viewport?.addEventListener('resize', this._onViewportChange);
    this._viewport?.addEventListener('scroll', this._onViewportChange);

    this.layout();
    if (this._open && !this.element.hidden) {
      this._content?.focus?.();
    }
  }

  /** Mount container beside a node, staying inside its shadow root when present. */
  public static portal(node: Node): Element | ShadowRoot {
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode();
    if (root.nodeType === 11 && (root as ShadowRoot).host) return root as ShadowRoot;
    return (node.ownerDocument ?? (node as Document)).body;
  }

  /** Whether this popup is still mounted and active. */
  public isOpen(): boolean {
    return this._open;
  }

  /** Updates the anchor rectangle, closing with `'gone'` when a previously measured owner disappears. */
  public setAnchorRect(rect: Popup.Rect | null): void {
    if (!this._open) return;
    this._anchorRect = rect;
    if (rect !== null) {
      const first = !this._hadRect;
      this._hadRect = true;
      this.layout();
      if (first && this._open && !this.element.hidden) {
        this._content?.focus?.();
      }
    } else if (this._hadRect) {
      this.close('gone');
    } else {
      this.layout();
    }
  }

  /** Recomputes placement after the viewport or popup content size changes. */
  public layout(): void {
    if (!this._open) return;
    if (this._anchorElement && !this._anchorElement.isConnected) {
      this.close('gone');
      return;
    }
    const anchor = this._readAnchorRect();
    if (!anchor) {
      this.element.hidden = true;
      return;
    }
    const layoutHeight = this._window?.innerHeight ?? 0;
    const bounds: Bounds = this._viewport
      ? { left: this._viewport.offsetLeft, top: this._viewport.offsetTop, width: this._viewport.width, height: this._viewport.height }
      : { left: 0, top: 0, width: this._window?.innerWidth ?? 0, height: layoutHeight };
    const minVisibleY = Math.min(0, bounds.top);
    const maxVisibleY = Math.max(layoutHeight, bounds.top + bounds.height);
    if ((bounds.height > 0 || layoutHeight > 0) && (anchor.y + anchor.height < minVisibleY || anchor.y > maxVisibleY)) {
      this.element.hidden = true;
      return;
    }
    this.element.hidden = false;
    this.element.style.maxWidth = bounds.width > 0 ? `${Math.max(0, bounds.width - 2 * margin)}px` : '';
    this.element.style.maxHeight = bounds.height > 0 ? `${Math.max(0, bounds.height - 2 * margin)}px` : '';
    const position = place({
      anchor,
      width: this.element.offsetWidth,
      height: this.element.offsetHeight,
      bounds,
    }, this._options);
    this.element.style.left = `${position.left}px`;
    this.element.style.top = `${position.top}px`;
    this.element.dataset.side = position.side;
  }

  /** Whether a node belongs to the popup, its anchor element, or its configured inside root. */
  public contains(node: Node): boolean {
    return this.element.contains(node)
      || (this._anchorElement !== null && this._anchorElement.contains(node))
      || (this._options.inside != null && this._options.inside.contains(node));
  }

  /** Removes the popup once, restoring focus when dismissed or focused inside before notifying listeners. */
  public close(reason: Popup.CloseReason = 'closed'): void {
    if (!this._open) return;
    this._open = false;
    this._composing = false;
    this.element.removeEventListener('compositionstart', this._onCompositionChange);
    this.element.removeEventListener('compositionend', this._onCompositionChange);
    this.element.removeEventListener('keydown', this._onKeyDown);
    this._document.removeEventListener('pointerdown', this._onPointerDown, true);
    this._window?.removeEventListener('scroll', this._onViewportChange, true);
    this._window?.removeEventListener('resize', this._onViewportChange);
    this._viewport?.removeEventListener('resize', this._onViewportChange);
    this._viewport?.removeEventListener('scroll', this._onViewportChange);
    const active = activeElement(this.element, this._document);
    const hadFocus = active !== null && this.element.contains(active);
    this.element.remove();
    if (this._options.dismiss !== false && (reason === 'dismissed' || (reason === 'closed' && hadFocus))) {
      this._focusOpener();
    }
    this._onDidClose.fire(reason);
  }

  /** Closes the popup if still open and disposes its emitters. */
  public override dispose(): void {
    this.close('closed');
    super.dispose();
  }

  private _readAnchorRect(): Popup.Rect | null {
    if (this._anchorElement) return this._anchorElement.getBoundingClientRect();
    return this._anchorRect;
  }

  private _focusOpener(): void {
    if (
      isFocusable(this._opener) && this._opener !== this._document.body &&
      this._opener !== this._document.documentElement && this._opener.isConnected
    ) {
      this._opener.focus();
      if (activeElement(this._opener, this._document) === this._opener) return;
    }
    const fallback = this._options.fallbackFocus;
    if (!fallback) return;
    if (isNode(fallback)) {
      if (isFocusable(fallback) && fallback.isConnected) fallback.focus();
    } else if (!fallback.isDisposed?.()) {
      fallback.focus();
    }
  }

  private _isComposingEvent(event: KeyboardEvent): boolean {
    return this._composing || event.isComposing || event.keyCode === 229;
  }

  private readonly _onViewportChange = (): void => {
    this.layout();
  };

  private readonly _onCompositionChange = (event: CompositionEvent): void => {
    this._composing = event.type === 'compositionstart';
  };

  private readonly _onKeyDown = (event: KeyboardEvent): void => {
    if (this._isComposingEvent(event)) return;
    if (this._options.dismiss !== false) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.close('dismissed');
        return;
      }
      if (event.key === 'Tab') {
        this.close('closed');
        return;
      }
    }
    this._onDidKeyDown.fire(event);
    if (event.defaultPrevented) {
      event.stopPropagation();
    }
  };

  private readonly _onPointerDown = (event: PointerEvent): void => {
    const path = event.composedPath?.() ?? (event.target ? [event.target] : []);
    if (path.some(target => isNode(target) && this.contains(target))) return;
    if (!this._anchorElement) {
      const rect = this._anchorRect;
      if (
        rect && event.clientX >= rect.x && event.clientX <= rect.x + rect.width &&
        event.clientY >= rect.y && event.clientY <= rect.y + rect.height
      ) return;
    }
    this.close('outside');
  };
}

/** Chooses a side with room, then keeps the popup within the viewport. */
function place(measured: Measurement, options: Popup.Options): Position {
  const { anchor, width, height, bounds } = measured;
  const anchorLeft = anchor.x;
  const anchorTop = anchor.y;
  const anchorRight = anchor.x + anchor.width;
  const anchorBottom = anchor.y + anchor.height;
  const minLeft = bounds.left + margin;
  const minTop = bounds.top + margin;
  const maxLeft = bounds.left + bounds.width - margin - width;
  const maxTop = bounds.top + bounds.height - margin - height;
  const room: Record<Popup.Side, number> = {
    below: maxTop - (anchorBottom + gap),
    above: anchorTop - gap - height - minTop,
    right: maxLeft - (anchorRight + gap),
    left: anchorLeft - gap - width - minLeft,
  };
  const sides: readonly Popup.Side[] = options.sides?.length ? options.sides : ['below', 'above'];
  const side = sides.find(candidate => room[candidate] >= 0) ?? sides.reduce((best, candidate) => room[candidate] > room[best] ? candidate : best);
  const align = options.align ?? 'start';
  let left: number;
  let top: number;
  switch (side) {
    case 'below':
      left = along(anchorLeft, anchorRight, width, align);
      top = anchorBottom + gap;
      break;
    case 'above':
      left = along(anchorLeft, anchorRight, width, align);
      top = anchorTop - gap - height;
      break;
    case 'right':
      left = anchorRight + gap;
      top = along(anchorTop, anchorBottom, height, align);
      break;
    case 'left':
      left = anchorLeft - gap - width;
      top = along(anchorTop, anchorBottom, height, align);
      break;
    default:
      return side satisfies never;
  }
  return {
    side,
    left: Math.max(minLeft, Math.min(maxLeft, left)),
    top: Math.max(minTop, Math.min(maxTop, top)),
  };
}

/** Aligns the popup along one side of its anchor. */
function along(start: number, end: number, size: number, align: Popup.Align): number {
  switch (align) {
    case 'start':
      return start;
    case 'center':
      return (start + end - size) / 2;
    case 'end':
      return end - size;
    default:
      return align satisfies never;
  }
}

export namespace Popup {
  /** Pure viewport rectangle in layout-viewport CSS pixels. */
  export interface Rect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }

  /** The side of its anchor a popup is placed on. */
  export type Side = 'below' | 'above' | 'right' | 'left';

  /** Placement along the chosen side of the anchor. */
  export type Align = 'start' | 'center' | 'end';

  /** Non-DOM focus owner, such as an editor instance. */
  export interface IFocusTarget {
    focus(): void;
    isDisposed?(): boolean;
  }

  /** Widget content whose root element and initial focus target are hosted inside a popup. */
  export interface IContent {
    readonly element: HTMLElement;
    focus?(): void;
  }

  /** Why a popup closed. */
  export type CloseReason = 'dismissed' | 'outside' | 'gone' | 'closed';

  /** Placement, anchor, and focus configuration for a popup. */
  export interface Options {
    /** Live DOM element to measure on layout, if anchored to an element. */
    readonly anchorElement?: Element | null;
    /** Initial measured viewport rectangle, updated via `setAnchorRect`. */
    readonly anchorRect?: Rect | null;
    /** Candidate sides in order of preference. Defaults to `['below', 'above']`. */
    readonly sides?: readonly Side[];
    /** Alignment along the chosen side. Defaults to `'start'`. */
    readonly align?: Align;
    /** Whether Escape, Tab, and outside pointer presses close the popup. Defaults to `true`. */
    readonly dismiss?: boolean;
    /** Mount root for this popup. Defaults to the content document's body. */
    readonly container?: Element | ShadowRoot;
    /** Additional root treated as inside for outside-press dismissal. */
    readonly inside?: Node | null;
    /** Focus origin. Omission captures the deepest active element at construction. */
    readonly opener?: Element | null;
    /** Focus destination when the opener cannot receive focus. */
    readonly fallbackFocus?: Element | IFocusTarget | null;
  }
}
