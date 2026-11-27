import { Notice, Plugin, TFile, setIcon } from "obsidian";

type Conjunction = "and" | "or" | "not";
type Scope = 0 | 1;

interface StoredFilter {
  id: string;
  scope: Scope;
  viewName: string;
  groupPath: number[];
  index: number;
  expression: string;
  conjunction: Conjunction;
}

interface PluginData {
  disabledFilters: Record<string, StoredFilter[]>;
}

interface StatementHook {
  plugin: BasesFilterControlsPlugin | null;
  originalSerialize: (this: Statement) => string;
}

interface EditorHook {
  plugin: BasesFilterControlsPlugin | null;
  view: BaseViewLike;
}

interface SectionHook {
  plugin: BasesFilterControlsPlugin | null;
  view: BaseViewLike;
  scope: Scope;
}

interface GroupHook {
  plugin: BasesFilterControlsPlugin | null;
}

interface ConjunctionHook {
  plugin: BasesFilterControlsPlugin | null;
  group: FilterGroup;
}

interface RowElements {
  rowEl: HTMLElement;
  conjunctionEl: HTMLElement;
}

interface Statement {
  containerEl: HTMLElement;
  filterEditor: FilterEditor;
  parent: FilterGroup;
  row?: RowElements | null;
  advancedInputMode: boolean;
  advancedInputValue: string;
  serialize(): string;
  toggleAdvancedMode?(): void;
  toggleAdvancedModeButton?: HTMLElement;
  reconcileVisibleFields(): void;
  setAdvancedValue(value: string): void;
  __bfcId?: string;
  __bfcDisabled?: boolean;
  __bfcHook?: StatementHook;
  __bfcToggleEl?: HTMLButtonElement;
  __bfcRenderedDisabled?: boolean;
}

interface FilterGroup {
  containerEl: HTMLElement;
  headerEl: HTMLElement;
  listEl: HTMLElement;
  filterEditor: FilterEditor;
  children: Array<Statement | FilterGroup>;
  conjunction: Conjunction;
  row?: RowElements | null;
  serialize(): unknown;
  setConjunction?(conjunction: Conjunction): void;
  insertChild?(child: Statement | FilterGroup, index: number): void;
  renderChildren(): void;
  __bfcHook?: GroupHook;
}

interface FilterSection {
  root: FilterGroup | null;
  render(filters: unknown, editor: FilterEditor): void;
  __bfcHook?: SectionHook;
}

interface FilterEditor {
  sections?: FilterSection[];
  root?: FilterGroup | null;
  save(): void;
  updateQuery?(...args: unknown[]): void;
  __bfcHook?: EditorHook;
  __bfcUpdateHook?: boolean;
  __bfcLegacyScope?: Scope;
}

interface QueryController {
  filterMenu?: {
    filterEditor?: FilterEditor;
    globalFilterBuilder?: FilterEditor;
    viewFilterBuilder?: FilterEditor;
  };
  viewName?: unknown;
}

interface BaseViewLike {
  file: TFile;
  controller?: QueryController;
}

type ConjunctionElement = HTMLElement & { __bfcHook?: ConjunctionHook };
type StatementConstructor = new (
  parsed: unknown,
  editor: FilterEditor,
  parent: FilterGroup,
) => Statement;

const DEFAULT_DATA: PluginData = { disabledFilters: {} };

function isGroup(value: Statement | FilterGroup): value is FilterGroup {
  return Array.isArray((value as FilterGroup).children);
}

function isConjunction(value: string): value is Conjunction {
  return value === "and" || value === "or" || value === "not";
}

export default class BasesFilterControlsPlugin extends Plugin {
  private data: PluginData = DEFAULT_DATA;
  private saveQueue: Promise<void> = Promise.resolve();
  private readonly refresh = (): void => {
    for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
      const view = leaf.view as unknown as BaseViewLike;
      if (view.file instanceof TFile) this.setupView(view);
    }
  };

  async onload(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<PluginData> | null;
    this.data = {
      disabledFilters: loaded?.disabledFilters ?? {},
    };

    this.app.workspace.onLayoutReady(this.refresh);
    this.registerEvent(this.app.workspace.on("layout-change", this.refresh));
    this.registerEvent(this.app.workspace.on("active-leaf-change", this.refresh));
    this.registerEvent(this.app.workspace.on("file-open", this.refresh));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        const filters = this.data.disabledFilters[oldPath];
        if (!filters) return;
        delete this.data.disabledFilters[oldPath];
        this.data.disabledFilters[file.path] = filters;
        this.queueSave();
      }),
    );
  }

  onunload(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
      const view = leaf.view as unknown as BaseViewLike;
      for (const editor of this.editorsFor(view)) {
        if (editor.__bfcHook) editor.__bfcHook.plugin = null;
        if (editor.root) this.teardownGroup(editor.root);
        for (const section of editor.sections ?? []) {
          if (section.__bfcHook) section.__bfcHook.plugin = null;
          if (section.root) this.teardownGroup(section.root);
        }
      }
    }
  }

  private setupView(view: BaseViewLike): void {
    const filterMenu = view.controller?.filterMenu;
    const modernEditor = filterMenu?.filterEditor;
    if (modernEditor && Array.isArray(modernEditor.sections)) {
      this.setupModernEditor(modernEditor, view);
      return;
    }
    const legacyEditors = [filterMenu?.globalFilterBuilder, filterMenu?.viewFilterBuilder];
    for (let scope = 0; scope < legacyEditors.length; scope++) {
      const editor = legacyEditors[scope];
      if (editor) this.setupLegacyEditor(editor, view, scope as Scope);
    }
  }

  private setupModernEditor(editor: FilterEditor, view: BaseViewLike): void {
    this.patchEditorSave(editor, view);
    const sections = editor.sections ?? [];
    for (let scope = 0; scope < sections.length; scope++) {
      const section = sections[scope];
      if (!section || typeof section.render !== "function") continue;
      if (!section.__bfcHook) {
        const hook: SectionHook = { plugin: this, view, scope: scope as Scope };
        const originalRender = section.render;
        section.render = function (filters: unknown, currentEditor: FilterEditor): void {
          originalRender.call(this, filters, currentEditor);
          if (this.root) hook.plugin?.restoreRoot(this.root, hook.view, hook.scope);
        };
        section.__bfcHook = hook;
      }
      section.__bfcHook.plugin = this;
      section.__bfcHook.view = view;
      section.__bfcHook.scope = scope as Scope;
      if (section.root) this.restoreRoot(section.root, view, scope as Scope);
    }
  }

  private setupLegacyEditor(editor: FilterEditor, view: BaseViewLike, scope: Scope): void {
    this.patchEditorSave(editor, view);
    editor.__bfcLegacyScope = scope;
    if (!editor.__bfcUpdateHook && typeof editor.updateQuery === "function") {
      const originalUpdate = editor.updateQuery;
      editor.updateQuery = function (...args: unknown[]): void {
        originalUpdate.apply(this, args);
        if (this.root) this.__bfcHook?.plugin?.restoreRoot(this.root, view, scope);
      };
      editor.__bfcUpdateHook = true;
    }
    if (editor.root) this.restoreRoot(editor.root, view, scope);
  }

  private patchEditorSave(editor: FilterEditor, view: BaseViewLike): void {
    if (!editor.__bfcHook) {
      const hook: EditorHook = { plugin: this, view };
      const originalSave = editor.save;
      editor.save = function (): void {
        originalSave.call(this);
        hook.plugin?.afterSave(this);
      };
      editor.__bfcHook = hook;
    }
    editor.__bfcHook.plugin = this;
    editor.__bfcHook.view = view;
  }

  private afterSave(editor: FilterEditor): void {
    const view = editor.__bfcHook?.view;
    if (!view) return;
    try {
      if (editor.__bfcLegacyScope !== undefined) {
        if (editor.root) this.syncSection(editor.root, view, editor.__bfcLegacyScope);
        return;
      }
      const sections = editor.sections ?? [];
      for (let scope = 0; scope < sections.length; scope++) {
        const root = sections[scope]?.root;
        if (root) this.syncSection(root, view, scope as Scope);
      }
    } catch (error) {
      console.error("Bases Filter Controls: could not save filter state", error);
    }
  }

  private restoreRoot(root: FilterGroup, view: BaseViewLike, scope: Scope): void {
    this.decorateGroup(root);

    const viewName = this.currentViewName(view);
    const records = (this.data.disabledFilters[view.file.path] ?? [])
      .filter((record) => record.scope === scope && record.viewName === viewName)
      .sort((a, b) => a.index - b.index);
    if (!records.length) return;

    const affected = new Set<FilterGroup>();
    for (const record of records) {
      if (this.findRowById(root, record.id)) continue;
      const group = this.findGroup(root, record.groupPath) ?? root;
      const row = this.createDisabledRow(root, group, record);
      if (!row) continue;
      if (!group.serialize() && isConjunction(record.conjunction)) {
        group.conjunction = record.conjunction;
        const select = group.headerEl.querySelector<HTMLSelectElement>("select.conjunction");
        if (select) select.value = record.conjunction;
      }
      const index = Math.min(Math.max(record.index, 0), group.children.length);
      if (group.insertChild) group.insertChild(row, index);
      else {
        group.children.splice(index, 0, row);
        row.parent = group;
      }
      affected.add(group);
    }

    for (const group of affected) {
      const children = group.children.filter((child) => {
        if (isGroup(child) || child.__bfcDisabled) return true;
        return this.originalExpression(child).trim() !== "";
      });
      if (children.length) group.children = children;
      group.renderChildren();
    }
    this.decorateGroup(root);
  }

  private createDisabledRow(
    root: FilterGroup,
    parent: FilterGroup,
    record: StoredFilter,
  ): Statement | null {
    const template = this.findStatement(root);
    if (!template) return null;
    try {
      const RowClass = Object.getPrototypeOf(template).constructor as StatementConstructor;
      const row = new RowClass(null, parent.filterEditor, parent);
      row.__bfcId = record.id;
      row.__bfcDisabled = true;
      if (row.toggleAdvancedMode) {
        row.toggleAdvancedMode();
        row.setAdvancedValue(record.expression);
        row.toggleAdvancedMode();
      } else {
        row.advancedInputMode = true;
        row.setAdvancedValue(record.expression);
        row.reconcileVisibleFields();
        row.toggleAdvancedModeButton?.click();
      }
      this.patchStatement(row);
      return row;
    } catch (error) {
      console.error("Bases Filter Controls: could not restore a filter", error);
      return null;
    }
  }

  private syncSection(root: FilterGroup, view: BaseViewLike, scope: Scope): void {
    const viewName = this.currentViewName(view);
    const collected: StoredFilter[] = [];
    const visit = (group: FilterGroup, groupPath: number[]): void => {
      let childGroupIndex = 0;
      for (let index = 0; index < group.children.length; index++) {
        const child = group.children[index];
        if (isGroup(child)) {
          visit(child, [...groupPath, childGroupIndex]);
          childGroupIndex++;
        } else if (child.__bfcDisabled) {
          const expression = this.originalExpression(child);
          if (!expression) continue;
          collected.push({
            id: child.__bfcId ?? this.assignId(child),
            scope,
            viewName,
            groupPath,
            index,
            expression,
            conjunction: group.conjunction,
          });
        }
      }
    };
    visit(root, []);

    const all = this.data.disabledFilters[view.file.path] ?? [];
    const retained = all.filter(
      (record) => !(record.scope === scope && record.viewName === viewName),
    );
    const next = [...retained, ...collected];
    if (JSON.stringify(all) === JSON.stringify(next)) return;

    if (next.length) this.data.disabledFilters[view.file.path] = next;
    else delete this.data.disabledFilters[view.file.path];
    this.queueSave();
  }

  private decorateGroup(group: FilterGroup): void {
    if (!group.__bfcHook) {
      const hook: GroupHook = { plugin: this };
      const originalRenderChildren = group.renderChildren;
      group.renderChildren = function (): void {
        originalRenderChildren.call(this);
        hook.plugin?.syncRowElements(this);
      };
      const originalSetConjunction = group.setConjunction;
      group.setConjunction = function (conjunction: Conjunction): void {
        if (originalSetConjunction) {
          originalSetConjunction.call(this, conjunction);
          const last = this.children[this.children.length - 1];
          if (!last || !last.serialize()) this.filterEditor.save();
        } else {
          this.conjunction = conjunction;
          this.renderChildren();
          this.filterEditor.save();
        }
        const select = this.headerEl.querySelector<HTMLSelectElement>("select.conjunction");
        if (select) select.value = conjunction;
        hook.plugin?.decorateGroup(this);
      };
      group.__bfcHook = hook;
    }
    group.__bfcHook.plugin = this;
    this.syncRowElements(group);

    for (let index = 0; index < group.children.length; index++) {
      const child = group.children[index];
      if (isGroup(child)) this.decorateGroup(child);
      else this.patchStatement(child);
      const conjunctionEl = child.row?.conjunctionEl as ConjunctionElement | undefined;
      if (conjunctionEl && index > 0) this.patchConjunctionElement(conjunctionEl, group);
    }
  }

  private syncRowElements(group: FilterGroup): void {
    const rows = Array.from(group.listEl.children).filter((element): element is HTMLElement => {
      return element instanceof HTMLElement && element.classList.contains("filter-row");
    });
    for (let index = 0; index < group.children.length; index++) {
      const rowEl = rows[index];
      const conjunctionEl = rowEl?.querySelector<HTMLElement>(":scope > .conjunction");
      if (!rowEl || !conjunctionEl) continue;
      group.children[index].row = { rowEl, conjunctionEl };
    }
  }

  private patchStatement(row: Statement): void {
    if (!row.__bfcId) this.assignId(row);
    if (!row.__bfcHook) {
      const hook: StatementHook = {
        plugin: this,
        originalSerialize: row.serialize,
      };
      row.serialize = function (): string {
        return this.__bfcDisabled ? "" : hook.originalSerialize.call(this);
      };
      row.__bfcHook = hook;
    }
    row.__bfcHook.plugin = this;

    const actions = row.containerEl.querySelector<HTMLElement>(":scope .filter-row-actions");
    if (!actions) return;
    let button = row.__bfcToggleEl;
    if (!button) {
      button = row.containerEl.ownerDocument.createElement("button");
      button.type = "button";
      button.className = "clickable-icon bases-filter-controls-toggle";
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        row.__bfcHook?.plugin?.toggleRow(row);
      });
      actions.prepend(button);
      row.__bfcToggleEl = button;
    }
    this.updateRowPresentation(row);
  }

  private patchConjunctionElement(element: ConjunctionElement, group: FilterGroup): void {
    if (!element.__bfcHook) {
      const hook: ConjunctionHook = { plugin: this, group };
      const toggle = (event: Event): void => {
        event.preventDefault();
        event.stopPropagation();
        hook.plugin?.toggleConjunction(hook.group);
      };
      element.addEventListener("click", toggle);
      element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") toggle(event);
      });
      element.__bfcHook = hook;
    }
    element.__bfcHook.plugin = this;
    element.__bfcHook.group = group;
    element.classList.add("bases-filter-controls-conjunction");
    element.setAttribute("role", "button");
    element.setAttribute("tabindex", "0");
    element.setAttribute("aria-label", "Переключить And / Or");
    element.title = "Переключить And / Or";
  }

  private toggleRow(row: Statement): void {
    const previous = !!row.__bfcDisabled;
    row.__bfcDisabled = !previous;
    this.updateRowPresentation(row);
    try {
      row.filterEditor.save();
    } catch (error) {
      row.__bfcDisabled = previous;
      this.updateRowPresentation(row);
      new Notice(`Не удалось переключить фильтр: ${this.errorMessage(error)}`);
    }
  }

  private toggleConjunction(group: FilterGroup): void {
    const next = group.conjunction === "or" ? "and" : "or";
    try {
      group.setConjunction?.(next);
    } catch (error) {
      new Notice(`Не удалось изменить логику фильтров: ${this.errorMessage(error)}`);
    }
  }

  private updateRowPresentation(row: Statement): void {
    const disabled = !!row.__bfcDisabled;
    row.containerEl.classList.toggle("bases-filter-controls-disabled", disabled);
    row.row?.rowEl.classList.toggle("bases-filter-controls-disabled", disabled);
    if (row.__bfcRenderedDisabled === disabled && row.__bfcToggleEl) return;
    row.__bfcRenderedDisabled = disabled;
    const button = row.__bfcToggleEl;
    if (!button) return;
    const label = disabled ? "Включить фильтр" : "Отключить фильтр";
    button.classList.toggle("is-active", !disabled);
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(!disabled));
    button.title = label;
    setIcon(button, "lucide-power");
  }

  private originalExpression(row: Statement): string {
    return row.__bfcHook?.originalSerialize.call(row) ?? row.serialize();
  }

  private findStatement(group: FilterGroup): Statement | null {
    for (const child of group.children) {
      if (!isGroup(child)) return child;
      const nested = this.findStatement(child);
      if (nested) return nested;
    }
    return null;
  }

  private findRowById(group: FilterGroup, id: string): Statement | null {
    for (const child of group.children) {
      if (!isGroup(child) && child.__bfcId === id) return child;
      if (isGroup(child)) {
        const nested = this.findRowById(child, id);
        if (nested) return nested;
      }
    }
    return null;
  }

  private findGroup(root: FilterGroup, path: number[]): FilterGroup | null {
    let group = root;
    for (const index of path) {
      const groups = group.children.filter(isGroup);
      const next = groups[index];
      if (!next) return null;
      group = next;
    }
    return group;
  }

  private currentViewName(view: BaseViewLike): string {
    return typeof view.controller?.viewName === "string" ? view.controller.viewName : "";
  }

  private editorsFor(view: BaseViewLike): FilterEditor[] {
    const filterMenu = view.controller?.filterMenu;
    if (filterMenu?.filterEditor) return [filterMenu.filterEditor];
    return [filterMenu?.globalFilterBuilder, filterMenu?.viewFilterBuilder].filter(
      (editor): editor is FilterEditor => !!editor,
    );
  }

  private assignId(row: Statement): string {
    const id = globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    row.__bfcId = id;
    return id;
  }

  private teardownGroup(group: FilterGroup): void {
    if (group.__bfcHook) group.__bfcHook.plugin = null;
    for (const child of group.children) {
      if (isGroup(child)) this.teardownGroup(child);
      else {
        if (child.__bfcHook) child.__bfcHook.plugin = null;
        child.__bfcToggleEl?.remove();
        child.__bfcToggleEl = undefined;
      }
      const conjunctionEl = child.row?.conjunctionEl as ConjunctionElement | undefined;
      if (conjunctionEl?.__bfcHook) {
        conjunctionEl.__bfcHook.plugin = null;
        conjunctionEl.classList.remove("bases-filter-controls-conjunction");
        conjunctionEl.removeAttribute("role");
        conjunctionEl.removeAttribute("tabindex");
        conjunctionEl.removeAttribute("aria-label");
        conjunctionEl.removeAttribute("title");
      }
    }
  }

  private queueSave(): void {
    this.saveQueue = this.saveQueue
      .then(() => this.saveData(this.data))
      .catch((error) => {
        console.error("Bases Filter Controls: could not write data.json", error);
      });
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
