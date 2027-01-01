/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Attrs, Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from 'prosemirror-state';
import type { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { decorateBlocks, updateBlockDecorations } from '../editor/decoration.js';
import type { KagamiMD } from '../editor/editor.js';
import { type LayoutSubscription, observeLayout } from '../editor/layout.js';
import { PluginDesc } from '../editor/plugin.js';
import { isLinkMarkType } from '../editor/reference.js';
import { registerRenderedSource } from '../editor/renderedsource.js';
import { standIn } from '../editor/reveal.js';
import { fieldSource, readField } from '../parse/field.js';
import { walkInline } from '../parse/inline.js';
import { BindingState } from '../state/bindings.js';
import { startState } from '../state/changes.js';
import { isolateHistory } from '../state/history.js';
import { compositionState } from '../state/input.js';
import { MarkRun } from '../state/markrun.js';
import { normalizationKey } from '../state/normalization.js';
import { getParser } from '../state/parser.js';
import { CollapsedReferenceImageSyntax, HTMLImageSyntax, HTMLTagBlockSyntax, ImageSyntax, ShortcutReferenceImageSyntax, WikiEmbedSyntax } from '../syntax/index.js';

/** Changes to one authored image since the last view publication. */
interface ImageChange {
  readonly before: string | null;
  readonly after: ImageOccurrence | null;
}

/** Document coordinates live in the decoration tree. Only redrawn widgets need new content. */
interface Images {
  readonly decorations: DecorationSet;
  readonly nextId: number;
  readonly changes: ReadonlyMap<string, ImageChange>;
}

const presentationKey = new PluginKey<Images>('image-widgets');

/** Present Markdown and HTML images while their source remains native document text. */
export function image(): PluginDesc[] {
  return [PluginDesc.viewState(imagePresentation)];
}

export interface ImageOccurrence {
  from: number;
  to: number;
  src: string;
  title: string;
  alt?: string;
  width?: number | null;
  height?: number | null;
  linked?: boolean;
}

/** Read the requested images in opening order. A widget needs both kinds
 * together, while source concealment and drag rendering use their own kinds. */
export function readImages(textblock: Node, start: number, kind: 'markdown' | 'html' | 'all'): ImageOccurrence[] {
  const { nodes, marks } = textblock.type.schema;
  const result: ImageOccurrence[] = [];
  if (kind !== 'markdown' && textblock.type === nodes.htmlTagBlock && textblock.attrs.tag === 'htmlImage' && textblock.attrs.destination) {
    result.push(readOccurrence(textblock.attrs, start, start + textblock.content.size));
  }
  const runs = MarkRun.read(textblock, type => {
    if (type === marks.htmlImage) return kind !== 'markdown';
    if (kind === 'html') return false;
    return type === marks.inlineImage || type === marks.fullReferenceImage ||
      type === marks.collapsedReferenceImage || type === marks.shortcutReferenceImage;
  });
  for (const run of runs) {
    const occurrence = readOccurrence(run.mark.attrs, start + run.from, start + run.to);
    if (!occurrence.src) continue;
    run.forEach(child => {
      if (child.marks.some(mark => isLinkMarkType(mark.type))) occurrence.linked = true;
    });
    result.push(occurrence);
  }
  return result;
}

/** Create the image element used by both document and drag-preview decorations. */
export function imageWidget(document: Document, occurrence: ImageOccurrence): HTMLImageElement {
  const element = document.createElement('img');
  element.className = 'md-image-object';
  element.src = occurrence.src;
  element.alt = '';
  element.referrerPolicy = 'no-referrer';
  element.contentEditable = 'false';
  element.spellcheck = false;
  element.dataset.imageWidget = 'true';
  if (occurrence.linked) element.dataset.linked = 'true';
  if (occurrence.title) element.title = occurrence.title;
  element.addEventListener('error', () => element.classList.add('md-image-broken'));
  element.addEventListener('load', () => element.classList.remove('md-image-broken'));
  return element;
}

/** A height-only image uses its intrinsic ratio so max-width can shrink both axes. */
function applyImageSize(dom: HTMLImageElement, width?: number | null, height?: number | null): void {
  if (!width && height && dom.naturalWidth > 0 && dom.naturalHeight > 0) {
    width = height * dom.naturalWidth / dom.naturalHeight;
    height = undefined;
  }
  const cssWidth = width ? `${width}px` : '';
  const cssHeight = height ? `${height}px` : '';
  const fit = height ? 'contain' : '';
  if (dom.style.width !== cssWidth) dom.style.width = cssWidth;
  if (dom.style.height !== cssHeight) dom.style.height = cssHeight;
  if (dom.style.objectFit !== fit) dom.style.objectFit = fit;
}

/** Edit this occurrence's dimensions, preserving its other authored source. */
export function resizeImage(state: EditorState, from: number, to: number, width: number, height: number): Transaction | null {
  if (
    from < 0 || to > state.doc.content.size || from >= to ||
    ![width, height].every(value => Number.isInteger(value) && value > 0 && value <= 0xffffffff)
  ) return null;
  return new ImageEdit(state, from, to, width, height).apply();
}

/** Image widgets and their gesture/resize lifetime belong to this plugin. */
export function imagePresentation(editor?: KagamiMD): Plugin<Images> {
  // Widgets are drawn before the plugin's view exists, so the attached view's presentation is made
  // on first use. A mounted view creates its own view-state plugins.
  let images: ImagePresentation | null = null;
  const attach = (view: EditorView) => images?.view === view ? images : images = new ImagePresentation(view, editor);
  return new Plugin<Images>({
    key: presentationKey,
    state: {
      init(_config, state) {
        return drawImages(state.doc, attach);
      },
      apply(tr, previous, before) {
        if (!tr.docChanged) return previous;
        const start = presentationKey.getState(startState(tr, before))!;
        return drawImages(tr.doc, attach, { tr, previous, start });
      },
    },
    props: {
      decorations: state => presentationKey.getState(state)?.decorations,
      handleDOMEvents: {
        click: (view, event) => attach(view).click(event),
        contextmenu: (view, event) => attach(view).contextmenu(event),
        dragstart: (view, event) => attach(view).dragstart(event),
      },
    },
    view(view) {
      const presentation = attach(view);
      presentation.connect();
      return {
        update: (view, previous) => presentation.update(view, previous),
        destroy() {
          presentation.destroy();
          if (images === presentation) images = null;
        },
      };
    },
    presentation: attach,
  });
}

/** Read the sorted deduplicated list of authored image destinations in the mounted view. */
export function readImageDestinations(editor: KagamiMD): readonly string[] {
  const view = editor.view;
  if (!view || view.isDestroyed) return Object.freeze([]);
  const plugin = presentationKey.get(view.state);
  if (!plugin) return Object.freeze([]);
  return plugin.spec.presentation(view).destinations();
}

/** Refresh mounted images after external URL mappings change. */
export function refreshImages(editor: KagamiMD): void {
  const view = editor.view;
  const plugin = view && presentationKey.get(view.state);
  if (!view || !plugin) return;
  plugin.spec.presentation(view).refresh(true);
}

/** Positions must follow each native transaction, including composition.
 * Fold repeated changes to a widget into the difference from the published view. */
function drawImages(
  doc: Node,
  attach: (view: EditorView) => ImagePresentation,
  update?: { readonly tr: Transaction; readonly previous: Images; readonly start: Images; },
): Images {
  let nextId = update?.previous.nextId ?? 1;
  const changes = new Map<string, ImageChange>(update && update.start !== update.previous ? update.previous.changes : undefined);
  const remove: decorateBlocks.OnRemove = spec => {
    const id = spec.key as string;
    const old = changes.get(id);
    const before = old ? old.before : (spec.occurrence as ImageOccurrence).src;
    if (before === null) changes.delete(id);
    else changes.set(id, { before, after: null });
  };
  const draw: decorateBlocks.Draw = (node, position, mapped) => {
    const occurrences = readImages(node, position + 1, 'all');
    if (!occurrences.length) return [];
    const retained = new Map<number, string>();
    for (const { from, spec } of mapped.find(position, position + node.nodeSize)) retained.set(from, spec.key);
    return occurrences.map(occurrence => {
      const id = retained.get(occurrence.to) ?? `image-occurrence:${nextId++}`;
      if (update) changes.set(id, { before: changes.get(id)?.before ?? null, after: occurrence });
      return imageDecoration(id, occurrence, attach);
    });
  };
  const decorations = update
    ? updateBlockDecorations(update.previous.decorations, update.tr, draw, [], remove)
    : decorateBlocks(doc, draw);
  return { decorations, nextId, changes };
}

/** A persistent decoration retains its own image, never the edit that drew it. */
function imageDecoration(id: string, occurrence: ImageOccurrence, attach: (view: EditorView) => ImagePresentation): Decoration {
  return standIn(occurrence.to, (view, getPos) => attach(view).mount(id, getPos, occurrence), {
    key: id,
    side: 1,
    ignoreSelection: false,
    // Leave the browser free to start an image drag. Click and dragstart have their own handlers.
    stopEvent: event => event.type === 'mousedown',
    occurrence,
  });
}

interface SourceChange {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** The source edit owns the syntax reading and the reverse-ordered text replacements. */
class ImageEdit {
  readonly text: string;
  readonly changes: SourceChange[] = [];

  constructor(readonly state: EditorState, readonly from: number, readonly to: number, readonly width: number, readonly height: number) {
    this.text = state.doc.textBetween(from, to, '\n', '\n');
  }

  apply(): Transaction | null {
    const at = this.state.doc.resolve(this.from);
    const offset = this.from - at.start();
    const syntax = imageSyntax(this.state, this.from, this.to);
    if (syntax instanceof ImageSyntax) this.markdown(syntax, offset);
    else if (syntax instanceof HTMLImageSyntax && syntax.destination) this.html(syntax);
    else return null;
    const tr = this.state.tr;
    this.changes.sort((a, b) => b.from - a.from);
    for (const change of this.changes) {
      if (this.text.slice(change.from, change.to) === change.text) continue;
      tr.insertText(change.text, this.from + change.from, this.from + change.to);
    }
    return tr.docChanged ? isolateHistory(tr) : null;
  }

  private markdown(syntax: ImageSyntax, offset: number): void {
    const size = syntax.size;
    let from = syntax.closingBracket.start - offset;
    let to = from;
    let space = from > syntax.openingBracket.end - offset ? ' ' : '';
    if (size) {
      from = size.equalsSign.start - offset;
      to = Math.max(size.equalsSign.end, size.width?.end ?? 0, size.height?.end ?? 0, size.separator?.end ?? 0) - offset;
      space = '';
    }
    this.changes.push({ from, to, text: `${space}=${this.width}x${this.height}` });
    if (syntax instanceof ShortcutReferenceImageSyntax || syntax instanceof CollapsedReferenceImageSyntax) {
      const label = this.text.slice(syntax.openingBracket.end - offset, syntax.closingBracket.start - offset);
      this.changes.push({ from: syntax.closingBracket.end - offset, to: this.text.length, text: `[${label}]` });
    }
  }

  private html(syntax: HTMLImageSyntax): void {
    let missing = '';
    for (const [name, value] of [['width', this.width], ['height', this.height]] as const) {
      const attributes = syntax.attributeRanges.filter(attribute => attribute.name === name);
      if (!attributes.length) missing += ` ${name}="${value}"`;
      for (const attribute of attributes) {
        if (!attribute.value) {
          this.changes.push({ from: attribute.nameEnd, to: attribute.nameEnd, text: `="${value}"` });
        } else {
          const text = attribute.value.quote ? String(value) : `"${value}"`;
          this.changes.push({ from: attribute.value.start, to: attribute.value.end, text });
        }
      }
    }
    if (missing) this.changes.push({ from: syntax.closingStart, to: syntax.closingStart, text: missing });
  }
}

/** The parser's image attributes supply presentation without reading the raw tag. */
function readOccurrence(attrs: Attrs, from: number, to: number): ImageOccurrence {
  return {
    from,
    to,
    src: attrs.destination,
    title: attrs.title ?? '',
    alt: attrs.alt,
    width: attrs.width,
    height: attrs.height,
  };
}

/** A widget keeps its current position while the decoration maps through edits. */
interface WidgetDOM extends HTMLImageElement {
  imageWidget?: ImageWidget;
}

class ImageWidget {
  readonly dom: WidgetDOM;
  private unregister: (() => void) | null = null;
  private destroyed = false;

  constructor(readonly presentation: ImagePresentation, public getPos: () => number | undefined, public occurrence: ImageOccurrence) {
    this.dom = imageWidget(presentation.view.dom.ownerDocument, occurrence);
    this.dom.imageWidget = this;
    this.dom.addEventListener('load', this.loaded);
    registerRenderedSource(this.dom, () => {
      const value = this.read();
      return value ? { from: value.from, to: value.to } : undefined;
    });
  }

  read(): ImageOccurrence | null {
    const view = this.presentation.view;
    const position = this.getPos();
    if (
      view.isDestroyed || !view.dom.contains(this.dom) || position === undefined ||
      position < 0 || position > view.state.doc.content.size
    ) return null;
    const at = view.state.doc.resolve(position);
    return at.parent.isTextblock ? readImages(at.parent, at.start(), 'all').find(value => value.to === position) ?? null : null;
  }

  paint(value: ImageOccurrence): void {
    this.occurrence = value;
    const dom = this.dom;
    const src = this.presentation.resolveURL(value.src);
    if (dom.getAttribute('src') !== src) dom.setAttribute('src', src);
    if (dom.title !== value.title) {
      if (value.title) dom.title = value.title;
      else dom.removeAttribute('title');
    }
    if (dom.alt !== (value.alt ?? '')) dom.alt = value.alt ?? '';
    if (value.linked) dom.dataset.linked = 'true';
    else delete dom.dataset.linked;
    if (!this.presentation.resizing?.active(this)) applyImageSize(dom, value.width, value.height);
  }

  attach(resizing: ImageResizing | null): void {
    this.unregister?.();
    this.unregister = resizing?.register(this) ?? null;
  }

  private loaded = (): void => {
    if (this.destroyed || !this.presentation.view.dom.contains(this.dom) || this.presentation.frozen()) return;
    this.paint(this.occurrence);
  };

  destroy(): void {
    this.destroyed = true;
    this.attach(null);
    this.dom.removeEventListener('load', this.loaded);
    this.dom.imageWidget = undefined;
  }
}

interface Gesture {
  readonly x: number;
  readonly y: number;
  moved: boolean;
}

/** One native view owns the image gestures, resolved URLs, and mounted widgets it shows. */
class ImagePresentation {
  resizing: ImageResizing | null = null;
  gesture: Gesture | null = null;
  private readonly widgets = new Map<string, ImageWidget>();
  private readonly dirty = new Set<string>();
  private readonly references = new Map<string, number>();
  private readonly changedDestinations = new Set<string>();
  private destinationsScheduled = false;
  private window: Window | null = null;

  constructor(readonly view: EditorView, readonly editor?: KagamiMD) {
    // A new attachment owns the entire initial presentation, including duplicate destinations.
    for (const { spec } of presentationKey.getState(view.state)!.decorations.find()) {
      const { src } = spec.occurrence as ImageOccurrence;
      this.references.set(src, (this.references.get(src) ?? 0) + 1);
    }
  }

  /** Only the first or last reference changes membership. A second change of
   * the same address before notification restores its previous membership. */
  private reference(src: string, delta: 1 | -1): void {
    const before = this.references.get(src) ?? 0;
    const count = before + delta;
    if (count) this.references.set(src, count);
    else this.references.delete(src);
    if (!this.editor || before > 0 && count > 0) return;
    if (!this.changedDestinations.delete(src)) this.changedDestinations.add(src);
  }

  /** A host query reads the committed set even before its notification microtask. */
  destinations(): readonly string[] {
    return Object.freeze([...this.references.keys()].sort());
  }

  resolveURL(destination: string): string {
    return this.editor?.resolveImageURL(destination) ?? destination;
  }

  /** Only a published state can change a widget or notify the host. A native
   * redraw may move a widget between parents while keeping its decoration. */
  update(view: EditorView, previous: EditorState): void {
    if (previous.doc !== view.state.doc) this.gesture = null;
    const images = presentationKey.getState(view.state)!;
    if (images !== presentationKey.getState(previous)) {
      for (const [id, { before, after }] of images.changes) {
        if (before !== after?.src) {
          if (before !== null) this.reference(before, -1);
          if (after) this.reference(after.src, 1);
        }
        if (after) this.noteOccurrence(id, after);
        else {
          this.widgets.get(id)?.destroy();
          this.widgets.delete(id);
          this.dirty.delete(id);
        }
      }
      if (this.changedDestinations.size) this.scheduleDestinations();
    }
    this.refresh();
  }

  private noteOccurrence(id: string, occurrence: ImageOccurrence): void {
    const widget = this.widgets.get(id);
    if (!widget || widget.occurrence === occurrence) return;
    widget.occurrence = occurrence;
    this.dirty.add(id);
  }

  mount(id: string, getPos: () => number | undefined, occurrence: ImageOccurrence): HTMLImageElement {
    const known = this.widgets.get(id);
    if (known) {
      known.getPos = getPos;
      this.noteOccurrence(id, occurrence);
      if (!this.frozen()) {
        this.dirty.delete(id);
        known.paint(occurrence);
      }
      return known.dom;
    }
    const widget = new ImageWidget(this, getPos, occurrence);
    this.widgets.set(id, widget);
    widget.attach(this.resizing);
    if (this.frozen()) this.dirty.add(id);
    else widget.paint(occurrence);
    return widget.dom;
  }

  frozen(): boolean {
    const view = this.view;
    const pointer = normalizationKey.getState(view.state);
    return !!(pointer?.isPointerActive || pointer?.isPointerSelecting || view.composing ||
      compositionState(view.state)?.isComposing);
  }

  refresh(urlsChanged = false): void {
    if (this.view.isDestroyed) return;
    if (urlsChanged) {
      for (const id of this.widgets.keys()) {
        this.dirty.add(id);
      }
    }
    if (this.window !== this.view.dom.ownerDocument.defaultView) {
      this.connect();
      return;
    }
    this.resizing?.update();
    if (this.frozen() || !this.dirty.size) return;
    const ids = [...this.dirty];
    this.dirty.clear();
    for (const id of ids) {
      const widget = this.widgets.get(id);
      if (widget && this.view.dom.contains(widget.dom)) widget.paint(widget.occurrence);
    }
  }

  /** Adoption changes the event window without changing the plugin or node views. */
  connect(): void {
    this.disconnect();
    const view = this.view;
    this.window = view.dom.ownerDocument.defaultView!;
    this.resizing = new ImageResizing(view);
    for (const widget of this.widgets.values()) widget.attach(this.resizing);
    view.dom.addEventListener('mousedown', this.down, true);
    this.window.addEventListener('mousemove', this.move);
    this.window.addEventListener('pointercancel', this.cancel);
    this.window.addEventListener('blur', this.cancel);
    this.refresh();
  }

  /** Materialize the sorted list only when an observer can see a net change. */
  private scheduleDestinations(): void {
    if (this.destinationsScheduled || !this.editor || this.editor.isDisposed()) return;
    this.destinationsScheduled = true;
    queueMicrotask(() => {
      this.destinationsScheduled = false;
      if (!this.changedDestinations.size || this.view.isDestroyed || !this.editor || this.editor.isDisposed()) return;
      this.changedDestinations.clear();
      const event = this.editor._onDidChangeImageDestinations;
      if (event.hasListeners()) event.fire(this.destinations());
    });
  }

  private disconnect(): void {
    this.view.dom.removeEventListener('mousedown', this.down, true);
    this.window?.removeEventListener('mousemove', this.move);
    this.window?.removeEventListener('pointercancel', this.cancel);
    this.window?.removeEventListener('blur', this.cancel);
    for (const widget of this.widgets.values()) widget.attach(null);
    this.resizing?.destroy();
    this.resizing = null;
    this.window = null;
    this.gesture = null;
  }

  private occurrence(target: EventTarget | null): ImageOccurrence | null {
    if (!(target instanceof this.view.dom.ownerDocument.defaultView!.Element)) return null;
    const dom = target.closest<HTMLElement>("[data-image-widget='true']");
    return dom ? (dom as WidgetDOM).imageWidget?.read() ?? null : null;
  }

  private down = (event: MouseEvent): void => {
    this.gesture = event.button === 0 && this.occurrence(event.target)
      ? { x: event.clientX, y: event.clientY, moved: false } : null;
  };

  private move = (event: MouseEvent): void => {
    const gesture = this.gesture;
    if (gesture && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 5) gesture.moved = true;
  };

  private cancel = (): void => {
    if (this.gesture) this.gesture.moved = true;
  };

  click(event: MouseEvent): boolean {
    if (
      event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ||
      event.defaultPrevented || !interactive(this.view)
    ) return false;
    const occurrence = this.occurrence(event.target);
    const moved = this.gesture?.moved ?? false;
    this.gesture = null;
    if (!occurrence || moved) return false;
    select(this.view, occurrence, 'alt');
    event.preventDefault();
    return true;
  }

  contextmenu(event: MouseEvent): boolean {
    if (event.defaultPrevented || !interactive(this.view)) return false;
    const occurrence = this.occurrence(event.target);
    if (!occurrence) return false;
    this.gesture = null;
    select(this.view, occurrence, 'full');
    event.preventDefault();
    return true;
  }

  dragstart(event: DragEvent): boolean {
    if (event.button !== 0 || event.defaultPrevented || !event.dataTransfer || !interactive(this.view)) return false;
    const occurrence = this.occurrence(event.target);
    if (!occurrence) return false;
    this.gesture = { x: event.clientX, y: event.clientY, moved: true };
    const selection = this.view.state.selection;
    if (selection.from > occurrence.from || selection.to < occurrence.to) select(this.view, occurrence, 'full');
    return false;
  }

  destroy(): void {
    this.disconnect();
    for (const widget of this.widgets.values()) widget.destroy();
    this.widgets.clear();
  }
}

function interactive(view: EditorView): boolean {
  return view.editable && !view.composing && !compositionState(view.state)?.isComposing;
}

function select(view: EditorView, occurrence: ImageOccurrence, kind: 'alt' | 'full'): void {
  let from = occurrence.from;
  let to = occurrence.to;
  if (kind === 'alt') {
    const syntax = imageSyntax(view.state, from, to);
    const base = view.state.doc.resolve(from).start();
    if (syntax instanceof HTMLImageSyntax) {
      const alt = syntax.attributeRanges.find(attribute => attribute.name === 'alt')?.value;
      from = alt ? occurrence.from + alt.start : occurrence.to;
      to = alt ? occurrence.from + alt.end : occurrence.to;
    } else if (syntax instanceof ImageSyntax) {
      from = base + syntax.openingBracket.end;
      to = base + syntax.closingBracket.start;
    } else if (syntax instanceof WikiEmbedSyntax) {
      const children = (syntax.alias ?? syntax.target).children;
      from = base + (children[0]?.start ?? syntax.closingBrackets.start);
      to = base + (children.at(-1)?.end ?? syntax.closingBrackets.start);
    }
  }
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
}

/** Read an image at an action boundary; presentation never supplies its grammar or ranges. */
function imageSyntax(state: EditorState, from: number, to: number): ImageSyntax | HTMLImageSyntax | WikiEmbedSyntax | null {
  const at = state.doc.resolve(from);
  if (!at.parent.isTextblock || at.parent.type.spec.code || to > at.end()) return null;
  const currentParser = getParser(state);
  if (at.parent.type === state.schema.nodes.htmlTagBlock) {
    if (from !== at.start() || to !== at.end()) return null;
    const blocks = currentParser.parseBlocks(fieldSource(at.parent));
    const block = blocks[0];
    return blocks.length === 1 && block instanceof HTMLTagBlockSyntax && block.tag instanceof HTMLImageSyntax
      ? block.tag : null;
  }
  const reading = readField(at, currentParser, BindingState.get(state));
  if (reading.kind === 'blocks') return null;
  let found: ImageSyntax | HTMLImageSyntax | WikiEmbedSyntax | null = null;
  walkInline(reading.children, node => {
    if (
      node.start === from - at.start() && node.end === to - at.start() &&
      (node instanceof ImageSyntax || node instanceof HTMLImageSyntax || node instanceof WikiEmbedSyntax)
    ) {
      found = node;
      return false;
    }
  });
  return found;
}

/** One resize gesture owns its initial geometry, live width and temporary style. */
class ResizeDrag {
  readonly doc: Node;
  readonly pointerId: number;
  readonly startX: number;
  readonly ratio: number;
  readonly original: string;
  width: number;
  moved = false;

  constructor(view: EditorView, readonly image: ImageWidget, readonly handle: HTMLElement, event: PointerEvent, readonly startWidth: number, readonly maxWidth: number, readonly zoom: number, readonly direction: number) {
    this.doc = view.state.doc;
    this.pointerId = event.pointerId;
    this.startX = event.clientX;
    this.ratio = image.dom.naturalWidth / image.dom.naturalHeight;
    this.original = image.dom.style.cssText;
    this.width = startWidth;
  }

  move(clientX: number): boolean {
    const delta = (clientX - this.startX) / this.zoom;
    if (Math.abs(delta) < 1 && !this.moved) return false;
    this.width = Math.max(1, Math.min(this.maxWidth, this.startWidth + this.direction * delta));
    this.moved = true;
    const style = this.image.dom.style;
    style.width = `${this.width}px`;
    style.height = `${this.width / this.ratio}px`;
    style.objectFit = 'contain';
    return true;
  }

  restore(): void {
    this.image.dom.style.cssText = this.original;
    if (this.handle.hasPointerCapture?.(this.pointerId)) this.handle.releasePointerCapture(this.pointerId);
  }

  commit(state: EditorState, occurrence: ImageOccurrence): Transaction | null {
    return resizeImage(state, occurrence.from, occurrence.to, Math.max(1, Math.round(this.width)), Math.max(1, Math.round(this.width / this.ratio)));
  }
}

/** One pair of hover handles lives outside the editable DOM of each mounted view. */
class ImageResizing {
  readonly window: Window;
  readonly dom: HTMLElement;
  readonly layout: LayoutSubscription;
  private target: ImageWidget | null = null;
  private drag: ResizeDrag | null = null;

  constructor(readonly view: EditorView) {
    const document = view.dom.ownerDocument;
    this.window = document.defaultView!;
    this.dom = document.createElement('div');
    this.dom.className = 'md-image-resize';
    this.dom.hidden = true;
    this.handle('left', -1);
    this.handle('right', 1);
    this.dom.addEventListener('pointerleave', this.leave);
    this.layout = observeLayout(view.dom, this.position);
    this.window.addEventListener('scroll', this.position, true);
    this.window.addEventListener('resize', this.position);
  }

  private handle(side: 'left' | 'right', direction: number): void {
    const handle = this.dom.ownerDocument.createElement('div');
    handle.className = `md-image-resizer-container md-image-resizer-container--${side}`;
    handle.title = 'Resize image';
    handle.appendChild(this.dom.ownerDocument.createElement('div')).className = 'md-image-resizer';
    handle.addEventListener('pointerdown', event => this.start(event, handle, direction));
    handle.addEventListener('lostpointercapture', () => { if (this.drag) this.hide(); });
    this.dom.append(handle);
  }

  register(widget: ImageWidget): () => void {
    const enter = () => {
      if (this.drag || !this.enabled() || !widget.dom.naturalWidth || widget.dom.hidden) return;
      this.target = widget;
      if (!this.dom.isConnected) this.view.dom.ownerDocument.body.append(this.dom);
      this.position();
    };
    widget.dom.addEventListener('pointerenter', enter);
    widget.dom.addEventListener('pointerleave', this.leave);
    return () => {
      widget.dom.removeEventListener('pointerenter', enter);
      widget.dom.removeEventListener('pointerleave', this.leave);
      if (this.target === widget) this.hide();
    };
  }

  active(widget: ImageWidget): boolean {
    return this.drag !== null && this.target === widget;
  }

  update(): void {
    if (
      !this.enabled() || this.drag && this.drag.doc !== this.view.state.doc ||
      this.target && (!this.target.read() || this.target.dom.hidden)
    ) this.hide();
    this.layout.schedule();
  }

  private enabled(): boolean {
    const pointer = normalizationKey.getState(this.view.state);
    return !this.view.isDestroyed && interactive(this.view) && !pointer?.isPointerActive &&
      !pointer?.isPointerSelecting;
  }

  private leave = (event: PointerEvent): void => {
    if (this.drag) return;
    const next = event.relatedTarget;
    if (
      next instanceof this.view.dom.ownerDocument.defaultView!.Node &&
      (this.dom.contains(next) || this.target?.dom === next)
    ) return;
    this.hide();
  };

  private position = (): void => {
    const target = this.target?.dom;
    if (!target || !this.view.dom.contains(target) || target.hidden) {
      this.dom.hidden = true;
      return;
    }
    const rect = target.getBoundingClientRect();
    this.dom.hidden = rect.width <= 0 || rect.height <= 0;
    this.dom.style.left = `${rect.left}px`;
    this.dom.style.top = `${rect.top}px`;
    this.dom.style.width = `${rect.width}px`;
    this.dom.style.height = `${rect.height}px`;
  };

  private start(event: PointerEvent, handle: HTMLElement, direction: number): void {
    if (event.button !== 0 || event.isPrimary === false || this.drag || !this.target || !this.enabled()) return;
    const dom = this.target.dom;
    if (!this.target.read() || !dom.naturalWidth || !dom.naturalHeight) return;
    const rect = dom.getBoundingClientRect();
    const width = parseFloat(this.window.getComputedStyle(dom).width);
    if (!width || !rect.width) return;
    let column = dom.parentElement!;
    while (column !== this.view.dom && ['inline', 'contents'].includes(this.window.getComputedStyle(column).display))
      column = column.parentElement!;
    const style = this.window.getComputedStyle(column);
    const maxWidth = column.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    if (maxWidth <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.drag = new ResizeDrag(this.view, this.target, handle, event, width, maxWidth, rect.width / width, direction);
    handle.setPointerCapture?.(event.pointerId);
    this.window.addEventListener('pointermove', this.move, true);
    this.window.addEventListener('pointerup', this.finish, true);
    this.window.addEventListener('pointercancel', this.cancel, true);
    this.window.addEventListener('keydown', this.keydown, true);
    this.window.addEventListener('blur', this.cancel);
  }

  private move = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId || !this.target) return;
    if (this.view.state.doc !== drag.doc || !this.enabled()) {
      this.hide();
      return;
    }
    event.preventDefault();
    if (drag.move(event.clientX)) this.position();
  };

  private finish = (event: PointerEvent): void => {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.move(event);
    const drag = this.drag;
    const occurrence = this.target?.read();
    event.preventDefault();
    event.stopPropagation();
    this.end();
    if (drag?.moved && occurrence && this.view.state.doc === drag.doc && this.enabled()) {
      const tr = drag.commit(this.view.state, occurrence);
      if (tr) this.view.dispatch(tr);
    }
    this.position();
    const rect = this.target?.dom.getBoundingClientRect();
    if (
      rect && (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom)
    ) this.hide();
  };

  private keydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.hide();
  };

  private cancel = (): void => this.hide();

  private end(): void {
    const drag = this.drag;
    this.drag = null;
    drag?.restore();
    this.window.removeEventListener('pointermove', this.move, true);
    this.window.removeEventListener('pointerup', this.finish, true);
    this.window.removeEventListener('pointercancel', this.cancel, true);
    this.window.removeEventListener('keydown', this.keydown, true);
    this.window.removeEventListener('blur', this.cancel);
  }

  private hide(): void {
    this.end();
    this.target = null;
    this.dom.hidden = true;
  }

  destroy(): void {
    this.hide();
    this.layout.destroy();
    this.window.removeEventListener('scroll', this.position, true);
    this.window.removeEventListener('resize', this.position);
    this.dom.remove();
  }
}
