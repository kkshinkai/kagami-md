/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable, MutableDisposable } from '@llvkagami/lifecycle';
import { List } from './list.js';
import { isNode, Popup } from './popup.js';

let completionLists = 0;

/** Reuses existing DOM rows when only the caret rectangle or active index changed. */
function sameItems(drawn: readonly CompletionList.Item[] | null, items: readonly CompletionList.Item[]): boolean {
  return drawn !== null && drawn.length === items.length && drawn.every((row, index) => {
    const next = items[index]!;
    return row.key === next.key && row.label === next.label && row.description === next.description && row.icon === next.icon;
  });
}

/**
 * Non-focus-taking completion list anchored at the editor caret.
 * Emits {@link onDidChoose}, {@link onDidPoint}, and {@link onDidDismiss} while leaving focus in the editor.
 */
export class CompletionList<T extends CompletionList.Item = CompletionList.Item> extends AbstractDisposable {
  private readonly _onDidChoose = this._register(new Emitter<T>());
  /** Fired when a candidate is accepted via {@link accept} or clicked with the pointer. */
  public get onDidChoose(): Event<T> { return this._onDidChoose.event; }

  private readonly _onDidPoint = this._register(new Emitter<T>());
  /** Fired when the pointer moves onto a candidate row. */
  public get onDidPoint(): Event<T> { return this._onDidPoint.event; }

  private readonly _onDidDismiss = this._register(new Emitter<void>());
  /** Fired when a pointer press outside both the popup and `inside` dismisses the list. */
  public get onDidDismiss(): Event<void> { return this._onDidDismiss.event; }

  private readonly _defaultListId = `kagami-completions-${++completionLists}`;
  private readonly _container: Element | ShadowRoot | undefined;
  private readonly _inside: Node | null | undefined;
  private readonly _content: HTMLElement;
  private readonly _status: HTMLElement;
  private readonly _optionIds = new Map<string, string>();
  private readonly _listSlot = this._register(new MutableDisposable<List>());
  private readonly _popupSlot = this._register(new MutableDisposable<Popup>());
  private _currentItems: readonly T[] = [];
  private _drawn: readonly CompletionList.Item[] | null = null;
  private _activeIndex = -1;

  public constructor(document: Document, options?: Element | ShadowRoot | CompletionList.Options) {
    super();
    if (isNode(options)) {
      this._container = options;
    } else if (options) {
      this._container = options.container;
      this._inside = options.inside;
    }
    this._content = document.createElement('div');
    this._content.className = 'kagami-completion-list';
    this._status = document.createElement('div');
    this._status.className = 'kagami-list-status';
    this._status.setAttribute('role', 'status');
    this._status.setAttribute('aria-live', 'polite');
  }

  /** Whether a node belongs to the currently mounted completion popup. */
  public contains(node: Node): boolean {
    return this._popupSlot.value?.element.contains(node) ?? false;
  }

  /** Returns the currently highlighted candidate, or `undefined` when hidden or empty. */
  public getActiveItem(): T | undefined {
    return this._popupSlot.value && this._activeIndex >= 0 ? this._currentItems[this._activeIndex] : undefined;
  }

  /** Hides the completion popup and clears active candidates while retaining option ID mappings. */
  public hide(): void {
    this._popupSlot.clear();
    this._drawn = null;
    this._currentItems = [];
    this._activeIndex = -1;
    this._status.textContent = '';
  }

  /** Shows or updates candidates at the given caret rectangle, or hides the list when given `null`. */
  public show(completions: CompletionList.Data<T> | null): void {
    if (!completions) {
      this.hide();
      return;
    }
    const listId = completions.listId ?? this._defaultListId;
    let activeIndex = -1;
    let nextStatus: string;
    if (completions.items.length > 0) {
      if (completions.activeKey !== undefined) {
        activeIndex = completions.items.findIndex(item => item.key === completions.activeKey);
        if (activeIndex < 0) throw new RangeError(`Unknown active completion key: ${completions.activeKey}`);
      } else {
        const previousKey = this._activeIndex >= 0 ? this._currentItems[this._activeIndex]?.key : undefined;
        const retained = previousKey === undefined ? -1 : completions.items.findIndex(item => item.key === previousKey);
        activeIndex = Math.max(0, retained);
      }
      const activeItem = completions.items[activeIndex]!;
      nextStatus = `${activeItem.label}, ${activeIndex + 1} of ${completions.items.length}`;
    } else {
      nextStatus = completions.status;
    }

    let list = this._listSlot.value;
    if (!list || list.element.id !== listId) {
      this._optionIds.clear();
      this._drawn = null;
      list = new List(this._content.ownerDocument, listId, completions.label);
      list.onDidChoose(index => {
        const item = this._currentItems[index];
        if (item !== undefined) this._onDidChoose.fire(item);
      });
      list.onDidPoint(index => {
        const item = this._currentItems[index];
        if (item === undefined) return;
        if (index !== this._activeIndex) this._setActiveIndex(index);
        this._onDidPoint.fire(item);
      });
      this._listSlot.value = list;
      this._content.replaceChildren(list.element, this._status);
    }

    if (list.element.getAttribute('aria-label') !== completions.label) {
      list.element.setAttribute('aria-label', completions.label);
    }
    if (this._content.dataset.type !== completions.type) {
      this._content.dataset.type = completions.type;
    }
    this._currentItems = completions.items;
    if (!sameItems(this._drawn, completions.items)) {
      const items = completions.items.map(item => ({
        ...item,
        id: this._optionId(listId, item.key),
      }));
      this._drawn = items;
      list.setItems(items, activeIndex);
    } else if (this._activeIndex !== activeIndex) {
      list.setActive(activeIndex);
    }
    this._activeIndex = activeIndex;

    if (completions.items.length === 0) {
      if (this._status.dataset.empty !== 'true') this._status.dataset.empty = 'true';
    } else {
      delete this._status.dataset.empty;
    }
    if (this._status.textContent !== nextStatus) this._status.textContent = nextStatus;

    let popup = this._popupSlot.value;
    const mounting = !popup;
    if (!popup) {
      const created = new Popup(this._content, {
        anchorRect: completions.rect,
        container: this._container,
        inside: this._inside,
        dismiss: true,
        opener: null,
      });
      created.onDidClose(reason => {
        if (this._popupSlot.value !== created) return;
        this._popupSlot.clearAndLeak();
        this._drawn = null;
        this._currentItems = [];
        this._activeIndex = -1;
        this._status.textContent = '';
        if (reason === 'outside') this._onDidDismiss.fire();
        created.dispose();
      });
      this._popupSlot.value = created;
      popup = created;
    } else {
      popup.setAnchorRect(completions.rect);
    }
    popup.layout();
    if (mounting && activeIndex >= 0) list.setActive(activeIndex);
  }

  /** Updates the anchor rectangle of the displayed popup without rebuilding candidates. */
  public setRect(rect: Popup.Rect): void {
    this._popupSlot.value?.setAnchorRect(rect);
  }

  /** Moves the highlighted candidate by `-1` or `1` with wraparound. */
  public move(delta: -1 | 1): boolean {
    const count = this._currentItems.length;
    if (!this._popupSlot.value || count === 0) return false;
    const base = this._activeIndex < 0 ? 0 : this._activeIndex;
    this._setActiveIndex((base + delta + count) % count);
    return true;
  }

  /** Accepts the currently highlighted candidate, if any. */
  public accept(): boolean {
    const item = this.getActiveItem();
    if (!item) return false;
    this._onDidChoose.fire(item);
    return true;
  }

  /** Hides the popup and clears retained option IDs before disposing child stores. */
  public override dispose(): void {
    this.hide();
    this._listSlot.clear();
    this._optionIds.clear();
    super.dispose();
  }

  private _setActiveIndex(index: number): void {
    const item = this._currentItems[index];
    const list = this._listSlot.value;
    if (!item || !list) return;
    this._activeIndex = index;
    list.setActive(index);
    const nextStatus = `${item.label}, ${index + 1} of ${this._currentItems.length}`;
    if (this._status.textContent !== nextStatus) this._status.textContent = nextStatus;
  }

  private _optionId(listId: string, key: string): string {
    let id = this._optionIds.get(key);
    if (id === undefined) {
      id = `${listId}-opt-${this._optionIds.size}`;
      this._optionIds.set(key, id);
    }
    return id;
  }
}

export namespace CompletionList {
  /** One completion option. */
  export interface Item {
    readonly key: string;
    readonly label: string;
    readonly description?: string;
    readonly icon?: string;
  }

  /** Mount and outside-press boundary configuration for a {@link CompletionList}. */
  export interface Options {
    readonly container?: Element | ShadowRoot;
    readonly inside?: Node | null;
  }

  /** Presentation payload passed to {@link CompletionList.show}. */
  export interface Data<T extends Item = Item> {
    readonly type: string;
    readonly label: string;
    readonly listId?: string;
    readonly items: readonly T[];
    readonly activeKey?: string;
    readonly status: string;
    readonly rect: Popup.Rect;
  }
}
