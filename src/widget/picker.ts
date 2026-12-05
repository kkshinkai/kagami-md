/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable } from '@llvkagami/lifecycle';
import { List } from './list.js';
import type { Popup } from './popup.js';

let pickers = 0;

/** A picker value paired with its persistent listbox option ID. */
interface Choice extends Picker.Item {
  readonly id: string;
}

/**
 * Searchable dialog with a combobox input and filtered listbox.
 * Keyboard focus stays in the input while arrow keys move the active option and Enter emits {@link onDidChoose}.
 */
export class Picker extends AbstractDisposable implements Popup.IContent {
  public readonly element: HTMLElement;

  private readonly _onDidChoose = this._register(new Emitter<string>());
  /** Emits the chosen item's `value` (or custom typed string when `allowCustom` is enabled). */
  public get onDidChoose(): Event<string> { return this._onDidChoose.event; }

  private readonly _options: Picker.Options;
  private readonly _input: HTMLInputElement;
  private readonly _list: List;
  private readonly _status: HTMLElement;
  private readonly _items: readonly Choice[];
  private _choices: readonly Choice[] = [];
  private _active = -1;
  private _composing = false;

  public constructor(document: Document, options: Picker.Options) {
    super();
    this._options = options;
    this.element = document.createElement('div');
    this.element.id = `kagami-picker-dialog-${++pickers}`;
    this.element.className = 'kagami-picker';
    this.element.setAttribute('role', 'dialog');
    this.element.setAttribute('aria-label', options.label);

    const listId = `kagami-picker-${pickers}`;
    const sourceItems = options.current && !options.items.some(item => item.value === options.current)
      ? [...options.items, { value: options.current, label: options.current }]
      : options.items;
    this._items = sourceItems.map((item, index) => ({ ...item, id: `${listId}-opt-${index}` }));

    this._input = this.element.appendChild(document.createElement('input'));
    this._input.className = 'kagami-picker-input';
    this._input.type = 'text';
    this._input.placeholder = options.placeholder;
    this._input.spellcheck = false;
    this._input.autocomplete = 'off';
    this._input.setAttribute('role', 'combobox');
    this._input.setAttribute('aria-label', options.label);
    this._input.setAttribute('aria-expanded', 'true');
    this._input.setAttribute('aria-controls', listId);
    this._input.setAttribute('aria-autocomplete', 'list');

    this._list = this._register(new List(document, listId, options.label));
    this._status = document.createElement('div');
    this._status.className = 'kagami-list-status';
    this._status.setAttribute('role', 'status');
    this._status.setAttribute('aria-live', 'polite');
    this.element.append(this._list.element, this._status);

    this._register(this._list.onDidChoose(this._choose, this));
    this._register(this._list.onDidPoint(this._activate, this));
    this._input.addEventListener('input', this._onInput);
    this._input.addEventListener('compositionstart', this._onCompositionChange);
    this._input.addEventListener('compositionend', this._onCompositionChange);
    this._input.addEventListener('keydown', this._onKeyDown);
    this._filter();
  }

  /** Focuses the search input and scrolls the active option into view. */
  public focus(): void {
    this._input.focus();
    this._list.setActive(this._active);
  }

  /** Unmounts the dialog and detaches input listeners. */
  public override dispose(): void {
    this._input.removeEventListener('input', this._onInput);
    this._input.removeEventListener('compositionstart', this._onCompositionChange);
    this._input.removeEventListener('compositionend', this._onCompositionChange);
    this._input.removeEventListener('keydown', this._onKeyDown);
    this.element.remove();
    super.dispose();
  }

  private _filter(): void {
    const { current, allowCustom, customLabelPrefix = 'Use' } = this._options;
    const query = this._input.value.trim();
    const wanted = query.toLowerCase();
    const matches = this._items.filter(item =>
      item.label.toLowerCase().includes(wanted) || item.value.toLowerCase().includes(wanted));
    const named = matches.some(item => item.label.toLowerCase() === wanted || item.value.toLowerCase() === wanted);
    if (allowCustom && query && !named) {
      matches.push({ value: query, label: `${customLabelPrefix} “${query}”`, id: `${this._list.element.id}-custom` });
    }
    this._choices = matches;
    const present = query ? 0 : this._choices.findIndex(choice => choice.value === current);
    const count = this._choices.length;
    this._active = count ? Math.max(0, present) : -1;
    const options = this._choices.map((choice): List.Item => ({
      id: choice.id,
      label: choice.label,
      current: choice.value === current,
    }));
    this._input.removeAttribute('aria-activedescendant');
    this._list.setItems(options, this._active);
    this._syncActiveDescendant();
    if (count === 0) {
      this._status.dataset.empty = 'true';
      this._status.textContent = 'No results.';
    } else {
      delete this._status.dataset.empty;
      this._status.textContent = `${count} ${count === 1 ? 'result' : 'results'}.`;
    }
  }

  private _activate(index: number): void {
    this._active = index;
    this._list.setActive(index);
    this._syncActiveDescendant();
  }

  private _syncActiveDescendant(): void {
    const choice = this._choices[this._active];
    if (choice) this._input.setAttribute('aria-activedescendant', choice.id);
    else this._input.removeAttribute('aria-activedescendant');
  }

  private _choose(index: number): void {
    const choice = this._choices[index];
    if (choice) this._onDidChoose.fire(choice.value);
  }

  private readonly _onInput = (): void => {
    this._filter();
  };

  private readonly _onCompositionChange = (event: CompositionEvent): void => {
    this._composing = event.type === 'compositionstart';
  };

  private readonly _onKeyDown = (event: KeyboardEvent): void => {
    if (this._composing || event.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) {
      event.stopPropagation();
      return;
    }
    const count = this._choices.length;
    switch (event.key) {
      case 'ArrowDown':
        if (count) this._activate((this._active + 1) % count);
        break;
      case 'ArrowUp':
        if (count) this._activate((this._active - 1 + count) % count);
        break;
      case 'Enter':
        if (this._active >= 0 && this._active < count) this._choose(this._active);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
}

export namespace Picker {
  /** One searchable value and its display label. */
  export interface Item {
    readonly value: string;
    readonly label: string;
  }

  /** Declarative configuration for a {@link Picker}. */
  export interface Options {
    readonly label: string;
    readonly placeholder: string;
    readonly items: readonly Item[];
    readonly current?: string;
    /** Offer the typed text itself when it does not match an existing item. */
    readonly allowCustom?: boolean;
    /** Prefix shown before the quoted query on the custom choice row. Defaults to `'Use'`. */
    readonly customLabelPrefix?: string;
  }
}
