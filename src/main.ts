import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import en from './locales/en.json';
import ja from './locales/ja.json';

const languages = ['en', 'ja'] as const;
type Language = typeof languages[number];
const resources: Record<Language, typeof en> = { en, ja };
type EditorOption = keyof typeof en.editorOptions;
type EditorSettings = Record<EditorOption, boolean> & { language: Language; fontFamily: string };

const editorOptionKeys = Object.keys(en.editorOptions) as EditorOption[];
const availableFontFamilies = await invoke<string[]>('list_monospace_fonts');
const fontChoiceKeys = ['monospace', ...availableFontFamilies.filter(name => name !== 'monospace')];
const editorSettingsKey = 'deqafed.editorSettings';
const legacyFontFamilies = new Map([
  ['"Consolas", monospace', 'Consolas'],
  ['"Cascadia Mono", monospace', 'Cascadia Mono'],
  ['"Cascadia Code", monospace', 'Cascadia Code'],
  ['"Courier New", monospace', 'Courier New'],
  ['"Lucida Console", monospace', 'Lucida Console'],
]);
const editorSettings = loadEditorSettings();
let language = editorSettings.language ?? 'en';
let messages = resources[language];

interface Editor {
  getValue(): string;
  getSettings(): EditorSettings;
  setSettings(patch: Partial<EditorSettings>): void;
  on(type: string, listener: () => void): () => void;
  execute(command: string): void;
  focus(): void;
  refresh(): void;
  destroy(): void;
}

interface OpenedFile {
  path: string;
  text: string;
}

interface FolderEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

interface DocumentTab {
  path: string | null;
  untitledNumber: number;
  savedText: string;
  lineEnding: '\n' | '\r\n';
  element: HTMLDivElement;
  editor: Editor;
}

const menu = document.querySelector<HTMLElement>('#menu')!;
const tabs = document.querySelector<HTMLElement>('#tabs')!;
const editors = document.querySelector<HTMLElement>('#editors')!;
const status = document.querySelector<HTMLElement>('#status')!;
const folderPane = document.querySelector<HTMLElement>('#folder-pane')!;
const folderName = document.querySelector<HTMLElement>('#folder-name')!;
const folderEntries = document.querySelector<HTMLElement>('#folder-entries')!;
const folderRefresh = document.querySelector<HTMLButtonElement>('#folder-refresh')!;
const folderClose = document.querySelector<HTMLButtonElement>('#folder-close')!;
const documents: DocumentTab[] = [];
let active: DocumentTab;
let folderPath: string | null = null;
let busy = false;
let closingWindow = false;
type EditorModule = {
  createEditor(element: HTMLElement, options: object): Promise<Editor>;
};
let editorModule: Promise<EditorModule> | undefined;

function loadEditorSettings(): Partial<EditorSettings> {
  const settings: Partial<EditorSettings> = {};
  try {
    const saved = JSON.parse(localStorage.getItem(editorSettingsKey) ?? 'null');
    if (saved?.language === 'en' || saved?.language === 'ja') settings.language = saved.language;
    const savedFontFamily = typeof saved?.fontFamily === 'string'
      ? legacyFontFamilies.get(saved.fontFamily) ?? saved.fontFamily
      : undefined;
    if (savedFontFamily === 'monospace' || availableFontFamilies.includes(savedFontFamily ?? '')) {
      settings.fontFamily = savedFontFamily;
    }
    for (const key of editorOptionKeys) {
      const value = saved?.[key];
      if (typeof value === 'boolean') settings[key] = value;
    }
  } catch {
    // Use the defaults if the saved settings cannot be read.
  }
  return settings;
}

function cssFontFamily(family: string): string {
  return family === 'monospace' ? family : `${CSS.escape(family)}, monospace`;
}

function toggleEditorOption(option: EditorOption): void {
  applyEditorSettings({ [option]: !active.editor.getSettings()[option] });
}

function applyEditorSettings(patch: Partial<EditorSettings>): void {
  const editorPatch = { ...patch };
  if (patch.fontFamily !== undefined) editorPatch.fontFamily = cssFontFamily(patch.fontFamily);
  for (const tab of documents) {
    tab.editor.setSettings(editorPatch);
  }
  Object.assign(editorSettings, patch);
  active?.editor.focus();
  localStorage.setItem(editorSettingsKey, JSON.stringify(editorSettings));
}

function setLanguage(next: Language): void {
  if (language === next) {
    active?.editor.focus();
    return;
  }
  language = next;
  messages = resources[language];
  renderMenu();
  renderFolderLabels();
  render();
  applyEditorSettings({ language });
}

function formatMessage(template: string, key: string, value: string): string {
  return template.replace(`{${key}}`, () => value);
}

function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'key' in error
      && typeof error.key === 'string' && Object.hasOwn(messages.errors, error.key)) {
    const template = messages.errors[error.key as keyof typeof messages.errors];
    const detail = 'detail' in error ? String(error.detail) : '';
    return formatMessage(template, 'detail', detail);
  }
  return error instanceof Error ? error.message : String(error);
}

function loadEditorModule(): Promise<EditorModule> {
  if (!editorModule) {
    const moduleUrl = new URL('/opticm/opticm.min.js', window.location.href).href;
    editorModule = (import(/* @vite-ignore */ moduleUrl) as Promise<EditorModule>).catch(error => {
      editorModule = undefined;
      throw new Error(formatMessage(messages.errors.loadEditor, 'detail', String(error)));
    });
  }
  return editorModule;
}

function dirty(tab: DocumentTab): boolean {
  return tab.editor.getValue() !== tab.savedText;
}

function tabName(tab: DocumentTab): string {
  return tab.path === null
    ? formatMessage(messages.tabs.untitled, 'number', String(tab.untitledNumber))
    : fileName(tab.path);
}

function nextUntitledNumber(): number {
  const usedNumbers = new Set<number>();
  for (const tab of documents) {
    if (tab.path === null) usedNumbers.add(tab.untitledNumber);
  }
  let number = 1;
  while (usedNumbers.has(number)) number++;
  return number;
}

function render(): void {
  tabs.replaceChildren();
  for (const tab of documents) {
    const item = document.createElement('div');
    item.className = `tab${tab === active ? ' active' : ''}`;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(tab === active));
    const label = document.createElement('span');
    label.className = 'tab-label';
    const name = tabName(tab);
    label.textContent = `${dirty(tab) ? '● ' : ''}${name}`;
    label.title = tab.path ?? name;
    label.addEventListener('click', () => activate(tab));
    const close = document.createElement('button');
    close.className = 'tab-close';
    close.textContent = '×';
    close.setAttribute('aria-label', formatMessage(messages.tabs.close, 'name', name));
    close.addEventListener('click', () => run(() => closeTab(tab)));
    item.append(label, close);
    tabs.append(item);
    tab.element.classList.toggle('active', tab === active);
  }
  status.textContent = active ? (active.path ?? messages.status.unsaved) : '';
  document.title = active ? `${dirty(active) ? '● ' : ''}${tabName(active)} - Deqafed` : 'Deqafed';
}

function activate(tab: DocumentTab): void {
  active = tab;
  render();
  tab.editor.refresh();
  tab.editor.focus();
}

async function addTab(path: string | null = null, text = '', emptyTab?: DocumentTab): Promise<void> {
  const element = document.createElement('div');
  element.className = 'editor active';
  if (active) active.element.classList.remove('active');
  editors.append(element);
  try {
    const { createEditor } = await loadEditorModule();
    const editor = await createEditor(element, {
      ...editorSettings,
      fontFamily: cssFontFamily(editorSettings.fontFamily ?? 'monospace'),
      value: text, language, codeLanguage: 'java',
    });
    const tab: DocumentTab = {
      path, untitledNumber: path === null ? nextUntitledNumber() : 0,
      savedText: editor.getValue(), lineEnding: text.includes('\r\n') ? '\r\n' : '\n', element, editor,
    };
    editor.on('change', render);
    if (emptyTab && isEmptyTab(emptyTab)) {
      documents[documents.indexOf(emptyTab)] = tab;
      emptyTab.editor.destroy();
      emptyTab.element.remove();
    } else {
      documents.push(tab);
    }
    activate(tab);
  } catch (error) {
    element.remove();
    if (active) active.element.classList.add('active');
    throw error;
  }
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function samePath(a: string | null, b: string): boolean {
  return a !== null && a.replaceAll('/', '\\').toLowerCase() === b.replaceAll('/', '\\').toLowerCase();
}

async function openFile(): Promise<void> {
  const { javaFiles, allFiles } = messages.dialogs;
  const file = await invoke<OpenedFile | null>('open_file', { javaFiles, allFiles });
  if (!file) return;
  const existing = documents.find(tab => samePath(tab.path, file.path));
  if (existing) activate(existing);
  else await addTab(file.path, file.text);
}

function renderFolderLabels(): void {
  folderPane.setAttribute('aria-label', messages.folder.label);
  folderRefresh.title = messages.folder.refresh;
  folderRefresh.setAttribute('aria-label', messages.folder.refresh);
  folderClose.title = messages.folder.close;
  folderClose.setAttribute('aria-label', messages.folder.close);
  folderEntries.querySelectorAll('.folder-empty').forEach(element => {
    element.textContent = messages.folder.empty;
  });
}

function renderFolderEntries(entries: FolderEntry[]): HTMLElement {
  const list = document.createElement('ul');
  list.className = 'folder-list';
  if (!entries.length) {
    const empty = document.createElement('li');
    empty.className = 'folder-empty';
    empty.textContent = messages.folder.empty;
    list.append(empty);
  }
  for (const entry of entries) {
    const item = document.createElement('li');
    if (entry.isDirectory) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = entry.name;
      summary.title = entry.path;
      details.append(summary);
      let loaded = false;
      let loading = false;
      details.addEventListener('toggle', async () => {
        if (!details.open || loaded || loading) return;
        loading = true;
        try {
          const children = await invoke<FolderEntry[]>('list_folder', { path: entry.path });
          details.append(renderFolderEntries(children));
          loaded = true;
        } catch (error) {
          details.open = false;
          window.alert(errorMessage(error));
        } finally {
          loading = false;
        }
      });
      item.append(details);
    } else {
      const button = document.createElement('button');
      button.className = 'folder-file';
      button.type = 'button';
      button.textContent = entry.name;
      button.title = entry.path;
      button.addEventListener('click', () => void run(() => openFolderFile(entry.path)));
      item.append(button);
    }
    list.append(item);
  }
  return list;
}

async function openFolderFile(path: string): Promise<void> {
  const existing = documents.find(tab => samePath(tab.path, path));
  if (existing) {
    activate(existing);
    return;
  }
  const file = await invoke<OpenedFile>('read_dropped_file', { path });
  await addTab(file.path, file.text);
}

async function openFolder(): Promise<void> {
  const path = await invoke<string | null>('pick_folder');
  if (!path) return;
  await showFolder(path);
}

async function showFolder(path: string): Promise<void> {
  const entries = await invoke<FolderEntry[]>('list_folder', { path });
  folderPath = path;
  folderName.textContent = fileName(path);
  folderName.title = path;
  folderEntries.replaceChildren(renderFolderEntries(entries));
  folderPane.hidden = false;
  active?.editor.refresh();
}

async function refreshFolder(): Promise<void> {
  const path = folderPath;
  if (!path) return;
  const entries = await invoke<FolderEntry[]>('list_folder', { path });
  if (folderPath === path) folderEntries.replaceChildren(renderFolderEntries(entries));
}

folderRefresh.textContent = '↻';
folderRefresh.addEventListener('click', () => void run(refreshFolder));
folderClose.textContent = '×';
folderClose.addEventListener('click', () => {
  folderPath = null;
  folderPane.hidden = true;
  folderEntries.replaceChildren();
  active?.editor.refresh();
  active?.editor.focus();
});
renderFolderLabels();

function isEmptyTab(tab: DocumentTab): boolean {
  return tab.path === null && tab.editor.getValue() === '' && !dirty(tab);
}

async function openPaths(paths: string[]): Promise<void> {
  const errors: string[] = [];
  for (const path of paths) {
    const existing = documents.find(tab => samePath(tab.path, path));
    if (existing) {
      activate(existing);
      continue;
    }
    try {
      if (await invoke<boolean>('dropped_path_is_directory', { path })) {
        await showFolder(path);
        continue;
      }
      const file = await invoke<OpenedFile>('read_dropped_file', { path });
      const emptyTab = isEmptyTab(active) ? active : documents.find(isEmptyTab);
      await addTab(file.path, file.text, emptyTab);
    } catch (error) {
      errors.push(`${path}\n${errorMessage(error)}`);
    }
  }
  if (errors.length) window.alert(errors.join('\n\n'));
}

async function save(tab: DocumentTab, saveAs = false): Promise<boolean> {
  const text = tab.editor.getValue();
  const otherPaths = documents.filter(other => other !== tab && other.path).map(other => other.path);
  const output = tab.lineEnding === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
  const path = await invoke<string | null>('save_file', {
    path: saveAs ? null : tab.path, name: tabName(tab), text: output, otherPaths,
    javaFiles: messages.dialogs.javaFiles,
  });
  if (!path) return false;
  tab.path = path;
  tab.savedText = text;
  render();
  return true;
}

async function mayClose(tab: DocumentTab): Promise<boolean> {
  if (!dirty(tab)) return true;
  activate(tab);
  const labels = messages.dialogs;
  const answer = await invoke<string>('confirm_save', {
    title: labels.saveChanges,
    description: formatMessage(labels.confirmSave, 'name', tabName(tab)),
    save: labels.save,
    discard: labels.discard,
    cancel: labels.cancel,
  });
  if (answer === 'save') return save(tab);
  return answer === 'discard';
}

async function closeTab(tab: DocumentTab): Promise<void> {
  if (!await mayClose(tab)) return;
  const index = documents.indexOf(tab);
  documents.splice(index, 1);
  tab.editor.destroy();
  tab.element.remove();
  if (!documents.length) await addTab();
  else if (tab === active) activate(documents[Math.min(index, documents.length - 1)]);
  else render();
}

async function closeWindow(): Promise<void> {
  for (const tab of [...documents]) {
    if (!await mayClose(tab)) return;
  }
  closingWindow = true;
  await getCurrentWindow().destroy();
}

async function run(action: () => void | Promise<unknown>): Promise<void> {
  if (busy) return;
  busy = true;
  try { await action(); }
  catch (error) { window.alert(errorMessage(error)); }
  finally { busy = false; }
}

type MenuItem = {
  label: string;
  shortcut?: string;
  option?: EditorOption;
  isDisabled?: () => boolean;
  action: () => void | Promise<unknown>;
} | null;

function closeMenus(): void {
  menu.querySelectorAll<HTMLButtonElement>('.submenu-trigger[aria-expanded="true"]')
    .forEach(trigger => trigger.setAttribute('aria-expanded', 'false'));
  menu.querySelectorAll('.open').forEach(item => item.classList.remove('open'));
}

function editorOptionItem(option: EditorOption): MenuItem {
  return {
    label: messages.editorOptions[option], option, action: () => toggleEditorOption(option),
  };
}

function renderMenu(): void {
  const labels = messages.menu;
  document.documentElement.lang = language;
  menu.setAttribute('aria-label', labels.label);
  tabs.setAttribute('aria-label', messages.tabs.label);
  menu.replaceChildren();
  renderMenuGroup(labels.file, [
    { label: labels.new, shortcut: 'Ctrl+N', action: () => addTab() },
    { label: labels.open, shortcut: 'Ctrl+O', action: openFile },
    { label: labels.openFolder, action: openFolder },
    { label: labels.save, shortcut: 'Ctrl+S', action: () => save(active) },
    { label: labels.saveAs, shortcut: 'Ctrl+Shift+S', action: () => save(active, true) },
    null,
    { label: labels.closeTab, shortcut: 'Ctrl+W', action: () => closeTab(active) },
    { label: labels.exit, action: closeWindow },
  ]);
  renderMenuGroup(labels.edit, [
    { label: labels.undo, shortcut: 'Ctrl+Z', action: () => active.editor.execute('undo') },
    { label: labels.redo, shortcut: 'Ctrl+Y', action: () => active.editor.execute('redo') },
    null,
    { label: labels.cut, shortcut: 'Ctrl+X', action: () => active.editor.execute('cut') },
    { label: labels.copy, shortcut: 'Ctrl+C', action: () => active.editor.execute('copy') },
    { label: labels.paste, shortcut: 'Ctrl+V', action: () => active.editor.execute('paste') },
    { label: labels.selectAll, shortcut: 'Ctrl+A', action: () => active.editor.execute('selectAll') },
    null,
    { label: labels.find, shortcut: 'Ctrl+F', action: () => active.editor.execute('find') },
    { label: labels.replace, shortcut: 'Ctrl+H', action: () => active.editor.execute('replace') },
    null,
    editorOptionItem('closeBrackets'),
    editorOptionItem('closeBraces'),
    editorOptionItem('easyLineSelection'),
  ]);
  const views = renderMenuGroup(labels.views, [
    editorOptionItem('structureHighlight'),
    editorOptionItem('declarationHighlight'),
    editorOptionItem('referenceHighlight'),
    editorOptionItem('syntaxHighlight'),
    editorOptionItem('semanticHighlight'),
    null,
    editorOptionItem('functionScrollMarkers'),
    editorOptionItem('bracketMatching'),
    editorOptionItem('rulers'),
    null,
  ]);
  const selectedFontChoice = editorSettings.fontFamily ?? 'monospace';
  views.append(renderFontSubmenu(
    labels.fontFamily,
    fontChoiceKeys,
    selectedFontChoice,
    choice => choice === 'monospace' ? labels.systemMonospace : choice,
    choice => {
      applyEditorSettings({ fontFamily: choice });
      renderMenu();
    },
  ));
  views.append(renderChoiceGroup(
    labels.language,
    languages,
    language,
    choice => messages.languages[choice],
    setLanguage,
  ));
  renderMenuGroup(labels.tools, [
    { label: labels.openTerminal, isDisabled: () => !active?.path, action: async () => {
      if (!active.path) {
        window.alert(messages.status.saveFirst);
        return;
      }
      await invoke('open_terminal', { path: active.path });
    } },
  ]);
}

function renderFontSubmenu(
  name: string,
  choices: readonly string[],
  selected: string,
  choiceLabel: (choice: string) => string,
  onSelect: (choice: string) => void,
): HTMLDivElement {
  const submenu = document.createElement('div');
  submenu.className = 'menu-submenu';
  const trigger = document.createElement('button');
  trigger.className = 'menu-item submenu-trigger';
  trigger.setAttribute('role', 'menuitem');
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const label = document.createElement('span');
  label.textContent = name;
  const current = document.createElement('span');
  current.className = 'shortcut';
  current.textContent = choiceLabel(selected);
  trigger.append(label, current);
  const popup = renderChoiceGroup(name, choices, selected, choiceLabel, onSelect);
  popup.classList.add('menu-popup', 'menu-submenu-popup');
  popup.setAttribute('role', 'menu');

  const closeSiblingSubmenus = (): void => {
    menu.querySelectorAll<HTMLElement>('.menu-submenu.open').forEach(open => {
      if (open === submenu) return;
      open.classList.remove('open');
      open.querySelector<HTMLButtonElement>('.submenu-trigger')
        ?.setAttribute('aria-expanded', 'false');
    });
  };
  const setOpen = (open: boolean): void => {
    if (open) closeSiblingSubmenus();
    submenu.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', String(open));
    submenu.classList.remove('open-left', 'open-up');
    if (open) {
      const bounds = popup.getBoundingClientRect();
      if (bounds.right > window.innerWidth) submenu.classList.add('open-left');
      if (bounds.bottom > window.innerHeight) submenu.classList.add('open-up');
    }
  };
  let pointerWithin = false;
  trigger.addEventListener('click', event => {
    event.stopPropagation();
    if (!submenu.classList.contains('open') || !pointerWithin) {
      setOpen(!submenu.classList.contains('open'));
    }
  });
  submenu.addEventListener('mouseenter', () => {
    pointerWithin = true;
    setOpen(true);
  });
  submenu.addEventListener('mouseleave', () => {
    pointerWithin = false;
    setOpen(false);
  });
  submenu.append(trigger, popup);
  return submenu;
}

function renderChoiceGroup<Choice extends string>(
  name: string,
  choices: readonly Choice[],
  selected: Choice,
  choiceLabel: (choice: Choice) => string,
  onSelect: (choice: Choice) => void,
): HTMLDivElement {
  const choiceGroup = document.createElement('div');
  choiceGroup.setAttribute('role', 'group');
  choiceGroup.setAttribute('aria-label', name);
  const heading = document.createElement('div');
  heading.className = 'menu-heading';
  heading.setAttribute('aria-hidden', 'true');
  heading.textContent = name;
  choiceGroup.append(heading);
  for (const choice of choices) {
    const entry = document.createElement('button');
    entry.className = 'menu-item';
    entry.setAttribute('role', 'menuitemradio');
    entry.setAttribute('aria-checked', String(choice === selected));
    entry.textContent = choiceLabel(choice);
    entry.addEventListener('click', () => {
      closeMenus();
      void run(() => onSelect(choice));
    });
    choiceGroup.append(entry);
  }
  return choiceGroup;
}

function renderMenuGroup(name: string, items: MenuItem[]): HTMLDivElement {
  const group = document.createElement('div');
  group.className = 'menu-group';
  const button = document.createElement('button');
  button.className = 'menu-button';
  button.textContent = name;
  const optionEntries = new Map<EditorOption, HTMLButtonElement>();
  const disabledEntries: { entry: HTMLButtonElement; isDisabled: () => boolean }[] = [];
  button.addEventListener('click', event => {
    event.stopPropagation();
    const wasOpen = group.classList.contains('open');
    closeMenus();
    if (!wasOpen) {
      const settings = active?.editor.getSettings();
      for (const [option, entry] of optionEntries) {
        entry.setAttribute('aria-checked', String(settings?.[option] ?? false));
        entry.disabled = !settings || (option === 'closeBraces' && !settings.closeBrackets);
      }
      for (const { entry, isDisabled } of disabledEntries) {
        entry.disabled = isDisabled();
      }
    }
    group.classList.toggle('open', !wasOpen);
  });
  const popup = document.createElement('div');
  popup.className = 'menu-popup';
  const hasOptions = items.some(item => item?.option);
  if (hasOptions) popup.setAttribute('role', 'menu');
  for (const item of items) {
    if (!item) {
      const separator = document.createElement('div');
      separator.className = 'separator';
      if (hasOptions) separator.setAttribute('role', 'separator');
      popup.append(separator);
      continue;
    }
    const entry = document.createElement('button');
    entry.className = 'menu-item';
    if (item.isDisabled) {
      entry.disabled = item.isDisabled();
      disabledEntries.push({ entry, isDisabled: item.isDisabled });
    }
    if (item.option) {
      entry.setAttribute('role', 'menuitemcheckbox');
      if (item.option === 'closeBraces') entry.classList.add('menu-item-indented');
      optionEntries.set(item.option, entry);
    } else if (hasOptions) {
      entry.setAttribute('role', 'menuitem');
    }
    const label = document.createElement('span');
    label.textContent = item.label;
    const shortcut = document.createElement('span');
    shortcut.className = 'shortcut';
    shortcut.textContent = item.shortcut ?? '';
    entry.append(label);
    if (!item.option) entry.append(shortcut);
    entry.addEventListener('click', () => { closeMenus(); void run(item.action); });
    popup.append(entry);
  }
  group.append(button, popup);
  menu.append(group);
  return popup;
}

renderMenu();
document.addEventListener('click', event => { if (!menu.contains(event.target as Node)) closeMenus(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeMenus();
  if (!event.ctrlKey || event.altKey || event.metaKey) return;
  const key = event.key.toLowerCase();
  const action = key === 'n' && !event.shiftKey ? () => addTab()
    : key === 'o' && !event.shiftKey ? openFile
      : key === 's' ? () => save(active, event.shiftKey)
        : key === 'w' && !event.shiftKey ? () => closeTab(active) : null;
  if (action) { event.preventDefault(); void run(action); }
});

await getCurrentWindow().onCloseRequested(event => {
  if (closingWindow) return;
  event.preventDefault();
  void run(closeWindow);
});
await run(() => addTab());
await getCurrentWindow().onDragDropEvent(({ payload }) => {
  if (payload.type === 'drop') void run(() => openPaths(payload.paths));
});
await run(async () => openPaths(await invoke<string[]>('startup_paths')));
