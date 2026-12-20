/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type EditorState, TextSelection } from 'prosemirror-state';
import { cellAround, CellSelection, type Rect } from 'prosemirror-tables';
import type { KagamiMD } from '../editor/editor.js';
import { routeHistoryKey } from '../editor/input.js';
import { elementRect, type RegisteredControl, syncControlExpanded, unregisteredControl } from '../editor/widget.js';
import type { EditorLoc } from '../source/index.js';
import { canRunCommand, compositionState } from '../state/input.js';
import { insertTableAxis, moveTableColumn, moveTableRow, tableGrid } from './table.js';
import { TableDrag } from './tabledrag.js';
import { tableStructuralRevision, type TableView } from './tableview.js';

const svgNamespace = 'http://www.w3.org/2000/svg';

/** One row or column of the current table revision. */
interface Target {
  readonly axis: TableHandles.Axis;
  readonly index: number;
}

/** The single mounted button and control ID for a logical axis target. */
interface Handle extends Target {
  readonly dom: HTMLDivElement;
  readonly button: HTMLButtonElement;
  readonly control: RegisteredControl;
}

/** A cell that exposes its two axis handles and, at the table edges, the add buttons. */
interface Cell {
  readonly row: number;
  readonly column: number;
}

/** A layout pass measures all positions against the same table and scrolling viewport. */
interface TableLayout {
  outer: DOMRect;
  port: DOMRect;
  table: DOMRect;
  rows: DOMRect[];
  columns: DOMRect[];
}

/** The row and column controls, their selection, and their measured layout. */
export class TableHandles {
  readonly controls: HTMLDivElement;
  readonly indicator: HTMLDivElement;
  readonly outline: HTMLDivElement;
  readonly addRow: HTMLDivElement;
  readonly addColumn: HTMLDivElement;
  readonly drag: TableDrag;
  private readonly liveHandles = new Map<string, Handle>();
  private readonly expandedKeys = new Set<string>();
  private readonly unmountedHandle: Handle;
  private revision: number | undefined;
  private activeCell: Cell | null = null;
  private hover: Cell | null = null;
  private selectedRect: Rect | null = null;
  document: Document;
  window: Window;
  connected = false;
  menu: TableHandles.Axis | null = null;
  selected: Target | null = null;
  observer: ResizeObserver | null = null;
  frame: number | null = null;
  private destroyed = false;

  /** Set up the table's controls outside contentDOM and bind gestures to their stable parent. */
  constructor(readonly owner: TableView) {
    this.document = owner.dom.ownerDocument;
    this.window = this.document.defaultView!;
    this.controls = this.div('kagami-table-drag-controls');
    this.controls.contentEditable = 'false';
    this.indicator = this.div('kagami-table-drag-indicator');
    this.outline = this.div('kagami-table-selection-outline');
    this.indicator.hidden = true;
    this.outline.hidden = true;
    this.indicator.setAttribute('aria-hidden', 'true');
    this.outline.setAttribute('aria-hidden', 'true');
    this.unmountedHandle = this.createHandle('row', 0);
    this.addRow = this.createAddButton('row');
    this.addColumn = this.createAddButton('column');
    this.controls.append(this.indicator, this.outline, this.addRow, this.addColumn);
    this.owner.dom.append(this.controls);
    this.drag = new TableDrag(this);
    this.controls.addEventListener('pointerdown', this.drag.pointerDown, true);
    this.controls.addEventListener('mousedown', this.drag.mouseDown, true);
    this.controls.addEventListener('dragstart', this.drag.consume);
    this.controls.addEventListener('keydown', this.handleKey);
    this.controls.addEventListener('focusout', this.focusOut);
    this.controls.addEventListener('click', this.click);
    this.owner.dom.addEventListener('pointermove', this.hoverMove);
    this.owner.dom.addEventListener('pointerleave', this.hoverLeave);
    this.render();
    this.scheduleLayout();
  }

  /** The drag preview follows the selected mount. Cleanup can also run after that mount retires. */
  get selectedHandle(): Handle {
    if (this.selected) {
      const handle = this.liveHandles.get(`${this.selected.axis}-${this.selected.index}`);
      if (handle) return handle;
    }
    return this.unmountedHandle;
  }

  /** Create overlay DOM in the table's current document. */
  div(className: string): HTMLDivElement {
    const element = this.document.createElement('div');
    element.className = className;
    return element;
  }

  /** Build one fixed-axis button. Only a mounted revision receives a control registration. */
  private createHandle(axis: TableHandles.Axis, index: number, revision?: number): Handle {
    const dom = this.div('kagami-table-axis-mount');
    dom.dataset.axis = axis;
    dom.dataset.index = String(index);
    dom.hidden = true;
    const button = dom.appendChild(this.document.createElement('button'));
    button.type = 'button';
    button.className = 'kagami-table-drag-handle';
    button.dataset.axis = axis;
    button.dataset.index = String(index);
    const label = axis === 'row' ? 'Row' : 'Column';
    button.setAttribute('aria-label', `${label} ${index + 1} actions`);
    const svg = this.document.createElementNS(svgNamespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    for (const y of [5, 12, 19]) {
      const circle = this.document.createElementNS(svgNamespace, 'circle');
      circle.setAttribute('cx', '12');
      circle.setAttribute('cy', String(y));
      circle.setAttribute('r', '2');
      svg.append(circle);
    }
    button.append(svg);
    const control = revision === undefined ? unregisteredControl : this.registerAxisControl(axis, index, button, revision);
    return { dom, button, control, axis, index };
  }

  /** Mount an initially hidden add button along the final row or column. */
  private createAddButton(axis: TableHandles.Axis): HTMLDivElement {
    const mount = this.div('kagami-table-add-mount');
    mount.hidden = true;
    const button = this.document.createElement('button');
    button.type = 'button';
    button.className = 'kagami-table-add';
    button.dataset.add = axis;
    button.setAttribute('aria-label', `Add ${axis}`);
    const svg = this.document.createElementNS(svgNamespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = this.document.createElementNS(svgNamespace, 'path');
    path.setAttribute('d', 'M12 5v14M5 12h14');
    svg.append(path);
    button.append(svg);
    mount.append(button);
    return mount;
  }

  /** Entering a table starts its controls; leaving still updates any previously drawn state. */
  private concerns(): boolean {
    const pos = this.owner.getPos();
    const selection = this.owner.view.state.selection;
    return !!this.hover || !!this.drag.state || !!this.selected || !!this.selectedRect || !!this.activeCell ||
      this.liveHandles.size > 0 || this.expandedKeys.size > 0 || this.connected !== this.owner.dom.isConnected ||
      this.document !== this.owner.dom.ownerDocument ||
      pos !== undefined && selection.from > pos && selection.to < pos + this.owner.node.nodeSize;
  }

  /** Reconcile the current selection with this table occurrence after the view has updated its node positions. */
  refresh(previous: EditorState, force = false): void {
    if (!force && !this.concerns()) return;
    this.refreshConnection();
    const available = this.available();
    if (previous.doc !== this.owner.view.state.doc || !available) this.drag.cancel();
    if (!available) this.hover = null;
    const cell = this.selectionRect();
    const selection = this.owner.view.state.selection;
    this.activeCell = available && cell && (selection instanceof TextSelection ||
        cell.bottom === cell.top + 1 && cell.right === cell.left + 1)
      ? { row: cell.top, column: cell.left } : null;
    const rect = selection instanceof CellSelection ? cell : null;
    this.selectedRect = rect;
    const map = tableGrid(this.owner.node);
    const row = rect && map && rect.left === 0 && rect.right === map.width && rect.bottom - rect.top === 1;
    const column = rect && map && rect.top === 0 && rect.bottom === map.height && rect.right - rect.left === 1;
    // A 1x1 selection fits both axes. Keep the one the user chose, while
    // always reading its index from the current mapped selection.
    if (column && (!row || this.selected?.axis === 'column')) {
      this.selected = { axis: 'column', index: rect.left };
    } else if (row) {
      this.selected = { axis: 'row', index: rect.top };
    } else {
      this.selected = null;
    }
    this.menu = this.selected && this.expandedKeys.has(`${this.selected.axis}-${this.selected.index}`) ? this.selected.axis : null;
    this.render();
    this.layout();
  }

  /** Rebind layout listeners and release control ownership when the table leaves its document. */
  private refreshConnection(): void {
    const connected = this.owner.dom.isConnected;
    const document = this.owner.dom.ownerDocument;
    if (connected === this.connected && document === this.document) return;
    this.releaseConnection();
    if (this.connected) this.retireHandles();
    this.connected = connected;
    this.document = document;
    this.window = document.defaultView!;
    this.hover = null;
    this.menu = null;
    if (!connected) return;
    this.window.addEventListener('scroll', this.layout, true);
    this.window.addEventListener('resize', this.layout);
    document.fonts?.addEventListener('loadingdone', this.fontsLoaded);
    const Observer = (this.window as Window & typeof globalThis).ResizeObserver;
    if (Observer) {
      this.observer = new Observer(this.layout);
      this.observer.observe(this.owner.table);
      this.observer.observe(this.owner.scrollDOM);
    }
  }

  /** Release window observers, frames and pointer capture belonging to this connection. */
  private releaseConnection(): void {
    this.drag.cancel();
    if (this.frame !== null) this.window.cancelAnimationFrame(this.frame);
    this.frame = null;
    this.observer?.disconnect();
    this.observer = null;
    this.window.removeEventListener('scroll', this.layout, true);
    this.window.removeEventListener('resize', this.layout);
    this.document.fonts?.removeEventListener('loadingdone', this.fontsLoaded);
  }

  /** Only a live, editable grid outside composition accepts handle gestures. */
  available(): boolean {
    return !this.destroyed && !this.owner.view.isDestroyed && canRunCommand(this.owner.view.state, this.owner.view) &&
      !!tableGrid(this.owner.node);
  }

  /** Read a column's explicit alignment or the public default alignment. */
  private columnAlign(index: number): KagamiMD.TableAlign {
    return this.owner.node.attrs.alignments[index] ?? 'default';
  }

  /** Reconcile the needed axis buttons in place so selecting, focusing or expanding one preserves its ID. */
  render(): void {
    const pos = this.owner.getPos();
    const revision = pos === undefined ? undefined : tableStructuralRevision(this.owner.view.state, pos);
    if (this.revision !== revision) {
      this.revision = revision;
      this.retireHandles();
    }
    const map = tableGrid(this.owner.node);
    const mounted = map !== null && !this.destroyed && !this.owner.view.isDestroyed && this.owner.view.editable &&
      this.owner.dom.isConnected && revision !== undefined;
    const enabled = mounted && canRunCommand(this.owner.view.state, this.owner.view);
    this.controls.hidden = !enabled;
    const wanted = new Set<string>();
    if (mounted) {
      const targets: Target[] = [];
      for (const cell of [this.activeCell, this.hover]) {
        if (!cell || cell.row >= map.height || cell.column >= map.width) continue;
        targets.push({ axis: 'row', index: cell.row }, { axis: 'column', index: cell.column });
      }
      if (this.selected) targets.push(this.selected);
      for (const { axis, index } of targets) {
        const key = `${axis}-${index}`;
        wanted.add(key);
        if (this.liveHandles.has(key)) continue;
        const handle = this.createHandle(axis, index, revision);
        this.liveHandles.set(key, handle);
        this.controls.insertBefore(handle.dom, this.addRow);
      }
    }
    for (const [key, handle] of this.liveHandles) {
      if (!mounted || !wanted.has(key) && !this.expandedKeys.has(key) && handle.button !== this.owner.view.root.activeElement) {
        this.retireHandle(key, handle);
        continue;
      }
      handle.button.disabled = !enabled;
      if (!enabled) handle.dom.hidden = true;
      handle.dom.dataset.selected = String(this.selected?.axis === handle.axis && this.selected.index === handle.index);
      if (!this.drag.state) {
        delete handle.dom.dataset.dragging;
        handle.dom.style.removeProperty('transform');
      }
    }
    for (const mount of [this.addRow, this.addColumn]) {
      (mount.firstElementChild as HTMLButtonElement).disabled = !enabled;
      if (!enabled || !this.activeCell && !this.hover) mount.hidden = true;
    }
    if (!this.selectedRect || !enabled) this.outline.hidden = true;
  }

  /** Remove the binding before destroying it, since collapsing an expanded control calls back into the view. */
  private retireHandle(key: string, handle: Handle): void {
    this.liveHandles.delete(key);
    this.expandedKeys.delete(key);
    handle.control.dispose();
    handle.dom.remove();
  }

  /** Release all IDs belonging to the previous table revision or connection. */
  private retireHandles(): void {
    this.menu = null;
    for (const [key, handle] of this.liveHandles) this.retireHandle(key, handle);
  }

  /** Measure on the next frame after the table's native DOM children have been updated. */
  scheduleLayout(): void {
    if (this.frame !== null || this.owner.view.isDestroyed) return;
    this.frame = this.window.requestAnimationFrame(() => {
      this.frame = null;
      this.layout();
    });
  }

  /** Locate the text selection's head cell or the native cell rectangle in this particular table occurrence. */
  private selectionRect(): Rect | null {
    const selection = this.owner.view.state.selection;
    const pos = this.owner.getPos();
    const map = tableGrid(this.owner.node);
    if (pos === undefined || !map || selection.from <= pos || selection.to >= pos + this.owner.node.nodeSize) return null;
    if (selection instanceof CellSelection) {
      if (selection.$anchorCell.start(-1) !== pos + 1 || selection.$headCell.start(-1) !== pos + 1) return null;
      return map.rectBetween(selection.$anchorCell.pos - pos - 1, selection.$headCell.pos - pos - 1);
    }
    if (!(selection instanceof TextSelection)) return null;
    const cell = cellAround(selection.$head);
    return cell && cell.start(-1) === pos + 1 ? map.findCell(cell.pos - pos - 1) : null;
  }

  /**
   * Reveal a whole row through its outline, outside the horizontal scroller.
   * Following selection.head would pull a wide table toward its last cell.
   */
  scrollRowSelectionIntoView(): boolean {
    if (this.selected?.axis !== 'row' || this.outline.hidden) return false;
    this.outline.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    return true;
  }

  /** Position live controls and their selection outline without changing logical ownership when clipped. */
  layout = (): void => {
    if (
      this.owner.view.isDestroyed || !this.owner.dom.isConnected || this.controls.hidden ||
      !this.liveHandles.size && !this.selectedRect
    ) return;
    const geometry: TableLayout = {
      outer: this.owner.dom.getBoundingClientRect(),
      port: this.owner.scrollDOM.getBoundingClientRect(),
      table: this.owner.table.getBoundingClientRect(),
      rows: this.owner.rects('row'),
      columns: this.owner.rects('column'),
    };
    this.drawHandles(geometry);
    this.drawSelection(geometry);
    this.drawAddButtons(geometry);
    this.drag.updateTarget();
  };

  /** Hide only the geometry of handles whose row or column edge lies outside the viewport. */
  private drawHandles(geometry: TableLayout): void {
    const { outer, port, table, rows, columns } = geometry;
    for (const handle of this.liveHandles.values()) {
      const row = handle.axis === 'row';
      const rect = (row ? rows : columns)[handle.index];
      handle.dom.hidden = !rect;
      if (!rect) continue;
      if (row) {
        const center = (rect.top + rect.bottom) / 2;
        handle.dom.hidden ||= table.left < port.left - 1 || center < port.top || center > port.bottom;
        handle.dom.style.left = `${table.left - outer.left - 5}px`;
        handle.dom.style.top = `${center - outer.top - 11}px`;
      } else {
        const center = (rect.left + rect.right) / 2;
        handle.dom.hidden ||= center < port.left || center > port.right;
        handle.dom.style.left = `${center - outer.left - 11}px`;
        handle.dom.style.top = `${table.top - outer.top - 5}px`;
      }
    }
  }

  /** Outline a native cell selection, clipped to the horizontal scrollport. */
  private drawSelection(geometry: TableLayout): void {
    const selection = this.selectedRect;
    this.outline.hidden = !selection;
    if (!selection) return;
    const first = this.owner.contentDOM.rows[selection.top]?.cells[selection.left]?.getBoundingClientRect();
    const last = this.owner.contentDOM.rows[selection.bottom - 1]?.cells[selection.right - 1]?.getBoundingClientRect();
    if (!first || !last) return;
    const { outer, port, table, columns, rows } = geometry;
    // Outline and handle start at the table's outer edge. Collapsed cell
    // borders sit half a pixel inside it; internal edges straddle the grid.
    const left = Math.max(selection.left === 0 ? table.left : first.left - 1, port.left);
    const right = Math.min(selection.right === columns.length ? table.right : last.right + 1, port.right);
    const top = selection.top === 0 ? table.top : first.top - 1;
    const bottom = selection.bottom === rows.length ? table.bottom : last.bottom + 1;
    this.outline.hidden = right <= left;
    Object.assign(this.outline.style, {
      left: `${left - outer.left}px`,
      top: `${top - outer.top}px`,
      width: `${Math.max(0, right - left)}px`,
      height: `${bottom - top}px`,
    });
  }

  /** Show each add button when either the caret or the pointer reaches its table edge. */
  private drawAddButtons(geometry: TableLayout): void {
    const { outer, port, table, rows, columns } = geometry;
    const hidden = !!this.drag.state || !!this.menu;
    const lastRow = rows.length - 1;
    const lastColumn = columns.length - 1;
    this.addRow.hidden = hidden || this.hover?.row !== lastRow && this.activeCell?.row !== lastRow;
    this.addColumn.hidden = hidden || this.hover?.column !== lastColumn && this.activeCell?.column !== lastColumn ||
      table.right > port.right + 1;
    // The add affordance spans the edge, four pixels outside it. Moving
    // toward the plus must not change its target to another cell.
    const left = Math.max(table.left, port.left);
    Object.assign(this.addRow.style, {
      left: `${left - outer.left}px`,
      top: `${table.bottom + 4 - outer.top}px`,
      width: `${Math.max(0, Math.min(table.right, port.right) - left)}px`,
      height: '12px',
    });
    Object.assign(this.addColumn.style, {
      left: `${table.right + 4 - outer.left}px`,
      top: `${table.top - outer.top}px`,
      width: '12px',
      height: `${table.height}px`,
    });
  }

  /** Font changes can move table edges without changing the document. */
  private fontsLoaded = (): void => this.scheduleLayout();

  /** Let native focus settle before releasing a mount that was kept solely by its focused button. */
  private focusOut = (): void => {
    queueMicrotask(() => {
      if (this.destroyed) return;
      this.render();
      this.layout();
    });
  };

  /** Expose the hovered cell's axes alongside the active cell's axes. */
  hoverMove = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' && !event.buttons) this.drag.mouseAllowed = true;
    if (this.drag.state || this.menu || event.buttons || !this.available()) return;
    const cell = (event.target as Element).closest?.('td,th') as HTMLTableCellElement | null;
    if (!cell || cell.closest('table') !== this.owner.table) return;
    this.hover = { row: (cell.parentElement as HTMLTableRowElement).rowIndex, column: cell.cellIndex };
    this.render();
    this.layout();
  };

  /** Withdraw pointer-only handles, retaining controls owned by the caret, focus or an open widget. */
  hoverLeave = (): void => {
    this.hover = null;
    if (this.drag.state) return;
    this.render();
    this.layout();
  };

  /** Select the axis, allowing the text being left to settle before a handle acts. */
  select(axis: TableHandles.Axis, index: number): boolean {
    const pos = this.owner.getPos();
    const map = tableGrid(this.owner.node);
    if (!this.available() || pos === undefined || !map) return false;
    const count = axis === 'row' ? map.height : map.width;
    if (!Number.isSafeInteger(index) || index < 0 || index >= count) return false;
    const row = axis === 'row' ? index : 0;
    const column = axis === 'column' ? index : 0;
    const $cell = this.owner.view.state.doc.resolve(pos + 1 + map.positionAt(row, column, this.owner.node));
    const revision = this.revision;
    this.selected = { axis, index };
    this.menu = this.expandedKeys.has(`${axis}-${index}`) ? axis : null;
    const selection = axis === 'row' ? CellSelection.rowSelection($cell) : CellSelection.colSelection($cell);
    this.owner.view.dispatch(this.owner.view.state.tr.setSelection(selection));
    return !this.destroyed && this.revision === revision;
  }

  /** Activate the same button that received the press, with the selected axis's current count and position. */
  chooseAction(axis: TableHandles.Axis, index: number): void {
    const key = `${axis}-${index}`;
    const handle = this.liveHandles.get(key);
    if (!handle || !this.select(axis, index) || this.liveHandles.get(key) !== handle) return;
    const pos = this.owner.getPos();
    const editor = this.owner.editor;
    const map = tableGrid(this.owner.node);
    if (pos === undefined || !editor || editor.isDisposed() || !map) return;
    const controlId = handle.control.id;
    const rect = elementRect(handle.button);
    switch (axis) {
      case 'row':
        editor.widgets.clickControl(Object.freeze({
          type: 'table-row',
          controlId,
          pos: pos as EditorLoc,
          rect,
          index,
          count: map.height,
        }));
        return;
      case 'column':
        editor.widgets.clickControl(Object.freeze({
          type: 'table-column',
          controlId,
          pos: pos as EditorLoc,
          rect,
          index,
          count: map.width,
          align: this.columnAlign(index),
        }));
        return;
    }
    axis satisfies never;
  }

  /** Bind an index to its revision. Horizontal scrolling affects the geometry anchor alone. */
  private registerAxisControl(axis: TableHandles.Axis, index: number, button: HTMLButtonElement, revision: number): RegisteredControl {
    const editor = this.owner.editor;
    if (!editor) return unregisteredControl;
    const mount = button.parentElement!;
    const key = `${axis}-${index}`;
    /** Resolve this exact mounted occurrence, including during synchronous editor state updates. */
    const livePos = (): number | undefined => {
      if (
        this.destroyed || this.owner.view.isDestroyed || this.revision !== revision ||
        this.liveHandles.get(key)?.button !== button || this.controls.parentNode !== this.owner.dom ||
        mount.parentNode !== this.controls || button.parentNode !== mount
      )
        return undefined;
      const pos = this.owner.getPos();
      return pos !== undefined && tableStructuralRevision(this.owner.view.state, pos) === revision ? pos : undefined;
    };
    return editor.widgets.registerControl({
      element: () => livePos() === undefined ? null : button,
      anchorElement: () => mount.hidden ? null : button,
      pos: livePos,
      tableAxis: () => livePos() === undefined ? undefined : { axis, index },
      setExpanded: (expanded, controlsId) => {
        syncControlExpanded(button, expanded, controlsId);
        if (livePos() === undefined || this.expandedKeys.has(key) === expanded) return;
        if (expanded) this.expandedKeys.add(key);
        else this.expandedKeys.delete(key);
        this.menu = this.selected && this.expandedKeys.has(`${this.selected.axis}-${this.selected.index}`) ? this.selected.axis : null;
        this.render();
        this.layout();
      },
    });
  }

  /** Insert beyond the last row or column after the originating selection settles. */
  private add(axis: TableHandles.Axis): void {
    const map = tableGrid(this.owner.node);
    if (!map) return;
    const count = axis === 'row' ? map.height : map.width;
    if (!this.select(axis, count - 1)) return;
    this.menu = null;
    this.render();
    this.owner.view.focus();
    insertTableAxis(axis, 'after')(this.owner.view.state, this.owner.view.dispatch, this.owner.view);
  }

  /** Route history and clipboard shortcuts from the handle that owns the selected range. */
  private handleKeyDown(event: KeyboardEvent): boolean {
    if (this.owner.view.isDestroyed) return false;
    if (routeHistoryKey(this.owner.view, event)) return true;
    if (
      event.altKey || !(event.metaKey || event.ctrlKey) || !this.selected ||
      this.handle(event) !== this.selectedHandle.button
    ) return false;
    switch (event.key.toLowerCase()) {
      case 'v':
        // Give the browser's paste default action back to the editable DOM.
        this.menu = null;
        this.render();
        this.owner.view.focus();
        return false;
      case 'c':
        event.preventDefault();
        this.owner.view.focus();
        this.owner.view.dom.ownerDocument.execCommand('copy');
        return true;
      case 'x':
        event.preventDefault();
        this.owner.view.focus();
        this.owner.view.dom.ownerDocument.execCommand('cut');
        return true;
      default:
        return false;
    }
  }

  /** Return the pressed axis button within this controller, or null for another target. */
  handle(event: Event): HTMLButtonElement | null {
    const button = (event.target as Element).closest?.('button[data-axis]') as HTMLButtonElement | null;
    return button && this.controls.contains(button) ? button : null;
  }

  /** Native button activation covers keyboard and assistive technology; pointer handles activate on release. */
  private click = (event: MouseEvent): void => {
    const button = (event.target as Element).closest('button');
    if (!button || !this.controls.contains(button) || !this.available()) return;
    const axis = button.dataset.add;
    if (axis === 'row' || axis === 'column') {
      this.add(axis);
    } else if (event.detail === 0) {
      const mount = button.parentElement!;
      this.chooseAction(mount.dataset.axis as TableHandles.Axis, Number(mount.dataset.index));
    }
  };

  /** Leave composing keys to the input method and use axis arrows to move the focused target. */
  private handleKey = (event: KeyboardEvent): void => {
    if (
      event.isComposing || event.keyCode === 229 || this.owner.view.composing ||
      compositionState(this.owner.view.state)?.isComposing
    ) return;
    if (this.handleKeyDown(event)) {
      event.stopPropagation();
      return;
    }
    const handle = this.handle(event);
    if (!handle || !this.available() || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const mount = handle.parentElement!;
    const axis = mount.dataset.axis as TableHandles.Axis;
    let delta: number;
    if (event.key === (axis === 'row' ? 'ArrowUp' : 'ArrowLeft')) delta = -1;
    else if (event.key === (axis === 'row' ? 'ArrowDown' : 'ArrowRight')) delta = 1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    const from = Number(mount.dataset.index);
    if (!this.select(axis, from)) return;
    const move = axis === 'row' ? moveTableRow : moveTableColumn;
    move(from, from + delta)(this.owner.view.state, this.owner.view.dispatch, this.owner.view);
    // A successful move issues a new revision and a new button at the destination.
    this.selectedHandle.button.focus();
  };

  /** Retire the current revision and release every gesture, focus and layout listener. */
  destroy(): void {
    this.destroyed = true;
    this.releaseConnection();
    this.retireHandles();
    this.controls.removeEventListener('pointerdown', this.drag.pointerDown, true);
    this.controls.removeEventListener('mousedown', this.drag.mouseDown, true);
    this.controls.removeEventListener('dragstart', this.drag.consume);
    this.controls.removeEventListener('keydown', this.handleKey);
    this.controls.removeEventListener('focusout', this.focusOut);
    this.controls.removeEventListener('click', this.click);
    this.owner.dom.removeEventListener('pointermove', this.hoverMove);
    this.owner.dom.removeEventListener('pointerleave', this.hoverLeave);
  }
}

export namespace TableHandles {
  /** The grid dimension addressed by one handle or add button. */
  export type Axis = 'row' | 'column';
}
