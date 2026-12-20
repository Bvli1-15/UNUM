/**
 * 归于一 · UNUM
 *
 * 把「预设 / 全局正则开关 / 美化主题 / 全局世界书」绑定到某个聊天或某个角色，
 * 打开对应聊天时自动切换；回到没绑定的聊天时，自动恢复你原来的设置。
 *
 * 优先级：这个聊天的绑定 > 这个角色的默认绑定 > 你在未绑定聊天里的设置
 */

import { selected_world_info, world_names } from '../../../world-info.js';
import { promptManager } from '../../../openai.js';

const MODULE = 'unum';
const LOG = '[归于一]';

/** 应用顺序：先换外观，再换世界书，再换预设，最后对齐正则开关 */
const ITEMS = ['theme', 'world', 'preset', 'regex'];
const ITEM_LABEL = {
    preset: '预设',
    regex: '全局正则',
    theme: '美化主题',
    world: '全局世界书',
};
const TEXT_PRESET_KINDS = ['instruct', 'context', 'sysprompt'];
const KIND_LABEL = {
    openai: '对话补全预设',
    textgenerationwebui: '文本补全预设',
    kobold: 'Kobold 预设',
    novel: 'NovelAI 预设',
    instruct: '指令模板',
    context: '上下文模板',
    sysprompt: '系统提示词',
};

const defaultSettings = {
    enabled: true,
    reloadChat: true,
    toast: true,
    lastItems: { preset: true, regex: true, theme: true, world: true },
    /** 角色/群组默认绑定：key = 'char:<头像文件名>' 或 'group:<群组id>' */
    characters: {},
    /** 未绑定状态下的设置，离开绑定聊天时用来恢复 */
    freeState: {},
    /** 每一项当前是否处于「被绑定接管」的状态 */
    activeBound: {},
};

const ctx = () => SillyTavern.getContext();

function settings() {
    const es = ctx().extensionSettings;
    if (!es[MODULE] || typeof es[MODULE] !== 'object') {
        es[MODULE] = structuredClone(defaultSettings);
    }
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (es[MODULE][key] === undefined) {
            es[MODULE][key] = structuredClone(value);
        }
    }
    return es[MODULE];
}

function save() {
    ctx().saveSettingsDebounced();
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/* ------------------------------------------------------------------ */
/* 当前角色 / 聊天                                                      */
/* ------------------------------------------------------------------ */

function charKey() {
    const c = ctx();
    if (c.groupId) return `group:${c.groupId}`;
    const character = c.characters?.[c.characterId];
    return character?.avatar ? `char:${character.avatar}` : null;
}

function charName() {
    const c = ctx();
    if (c.groupId) return c.groups?.find(g => g.id == c.groupId)?.name ?? '群聊';
    return c.characters?.[c.characterId]?.name ?? '';
}

function chatId() {
    return ctx().getCurrentChatId?.() ?? null;
}

/** 不同角色的聊天文件可能同名，所以用「角色 + 聊天」一起区分 */
function contextKey() {
    const id = chatId();
    return id ? `${charKey()}|${id}` : null;
}

/* ------------------------------------------------------------------ */
/* 读取当前状态                                                          */
/* ------------------------------------------------------------------ */

function currentApiId() {
    const api = ctx().mainApi;
    return api === 'koboldhorde' ? 'kobold' : api;
}

function readPresetNames() {
    const out = {};
    const api = currentApiId();
    const main = ctx().getPresetManager(api);
    if (main) {
        const name = main.getSelectedPresetName();
        if (name) out[api] = name;
    }
    if (api !== 'openai') {
        for (const kind of TEXT_PRESET_KINDS) {
            const manager = ctx().getPresetManager(kind);
            const name = manager?.getSelectedPresetName();
            if (name) out[kind] = name;
        }
    }
    return out;
}

/* ---------- 预设条目开关（对话补全的提示词管理器） ---------- */

function pmReady() {
    return currentApiId() === 'openai' && promptManager?.serviceSettings && promptManager.activeCharacter;
}

/** 当前已加载预设里，所有可以开关的条目：[{ id, name, enabled }] */
function currentPromptEntries() {
    if (!pmReady()) return [];
    const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
    return order.map(entry => {
        const prompt = promptManager.getPromptById(entry.identifier);
        if (!prompt || !promptManager.isPromptToggleAllowed(prompt)) return null;
        return { id: entry.identifier, name: prompt.name || entry.identifier, enabled: !!entry.enabled };
    }).filter(Boolean);
}

/** 没加载的预设：从预设文件里读它保存的条目开关 */
function savedPromptEntries(presetName) {
    if (!pmReady()) return [];
    try {
        const preset = ctx().getPresetManager('openai')?.getCompletionPresetByName(presetName);
        if (!preset || !Array.isArray(preset.prompt_order)) return [];
        const dummy = String(promptManager.configuration?.promptOrder?.dummyId ?? 100001);
        const list = preset.prompt_order.find(x => String(x.character_id) === dummy) ?? preset.prompt_order[preset.prompt_order.length - 1];
        const prompts = new Map((preset.prompts ?? []).map(p => [p.identifier, p]));
        return (list?.order ?? []).map(entry => {
            const prompt = prompts.get(entry.identifier) ?? promptManager.getPromptById(entry.identifier);
            if (!prompt || !promptManager.isPromptToggleAllowed(prompt)) return null;
            return { id: entry.identifier, name: prompt.name || entry.identifier, enabled: !!entry.enabled };
        }).filter(Boolean);
    } catch {
        return [];
    }
}

function readToggles() {
    if (!pmReady()) return null;
    const preset = ctx().getPresetManager('openai')?.getSelectedPresetName();
    const map = Object.fromEntries(currentPromptEntries().map(e => [e.id, e.enabled]));
    return { preset, map };
}

/** 兼容旧版绑定：旧版只存了 { openai: '预设名' } */
function normalizePreset(value) {
    if (!value || typeof value !== 'object') return { names: {}, toggles: null };
    if (value.names) return { names: value.names, toggles: value.toggles ?? null };
    return { names: value, toggles: null };
}

function readPresets() {
    return { names: readPresetNames(), toggles: readToggles() };
}

function globalRegexScripts() {
    const list = ctx().extensionSettings.regex;
    return Array.isArray(list) ? list : [];
}

function readRegex() {
    const scripts = globalRegexScripts();
    return {
        known: scripts.map(s => s.id),
        enabled: scripts.filter(s => !s.disabled).map(s => s.id),
    };
}

function readTheme() {
    return ctx().powerUserSettings?.theme ?? '';
}

function readWorld() {
    return Array.isArray(selected_world_info) ? [...selected_world_info] : [];
}

function readItem(item) {
    switch (item) {
        case 'preset': return readPresets();
        case 'regex': return readRegex();
        case 'theme': return readTheme();
        case 'world': return readWorld();
    }
}

/* ------------------------------------------------------------------ */
/* 应用                                                                 */
/* ------------------------------------------------------------------ */

const missingWarned = new Set();
function warnMissing(what) {
    if (missingWarned.has(what)) return;
    missingWarned.add(what);
    toastr.warning(`找不到：${what}（可能被改名或删除了），这一项先跳过。`, '归于一');
}

async function applyPresetNames(map) {
    if (!map || typeof map !== 'object') return false;
    const api = currentApiId();
    let changed = false;
    for (const [kind, name] of Object.entries(map)) {
        const isText = TEXT_PRESET_KINDS.includes(kind);
        if (isText && api === 'openai') continue;
        if (!isText && kind !== api) continue;
        const manager = ctx().getPresetManager(kind);
        if (!manager) continue;
        if (manager.getSelectedPresetName() === name) continue;
        const value = manager.findPreset(name);
        if (value === undefined || value === null) {
            warnMissing(`${KIND_LABEL[kind] ?? kind}「${name}」`);
            continue;
        }
        await manager.selectPreset(value);
        changed = true;
    }
    return changed;
}

function applyToggles(toggles) {
    if (!toggles?.map || !pmReady()) return false;
    // 条目开关只对绑定时的那个预设有意义
    const current = ctx().getPresetManager('openai')?.getSelectedPresetName();
    if (toggles.preset && current !== toggles.preset) return false;
    const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
    let changed = false;
    for (const entry of order) {
        if (!(entry.identifier in toggles.map)) continue; // 绑定之后新加的条目不动
        const want = !!toggles.map[entry.identifier];
        if (!!entry.enabled !== want) {
            entry.enabled = want;
            changed = true;
        }
    }
    if (changed) {
        promptManager.saveServiceSettings();
        try { promptManager.render(false); } catch { /* ignore */ }
    }
    return changed;
}

async function applyPresets(value) {
    const { names, toggles } = normalizePreset(value);
    const nameChanged = await applyPresetNames(names);
    const toggleChanged = applyToggles(toggles);
    lastPresetNameChanged = nameChanged;
    return nameChanged || toggleChanged;
}

let lastPresetNameChanged = false;

function applyRegex(target) {
    if (!target || !Array.isArray(target.known)) return false;
    const known = new Set(target.known);
    const enabled = new Set(target.enabled ?? []);
    let changed = false;
    for (const script of globalRegexScripts()) {
        // 绑定之后才新建的正则不在快照里，保持原样
        if (!known.has(script.id)) continue;
        const shouldDisable = !enabled.has(script.id);
        if (!!script.disabled !== shouldDisable) {
            script.disabled = shouldDisable;
            changed = true;
        }
    }
    if (changed) save();
    return changed;
}

function applyTheme(name) {
    if (!name || readTheme() === name) return false;
    const exists = $('#themes option').toArray().some(o => o.value === name);
    if (!exists) {
        warnMissing(`美化主题「${name}」`);
        return false;
    }
    $('#themes').val(name).trigger('change');
    return true;
}

function sameSet(a, b) {
    if (a.length !== b.length) return false;
    const set = new Set(a);
    return b.every(x => set.has(x));
}

function applyWorld(names) {
    if (!Array.isArray(names)) return false;
    const all = Array.isArray(world_names) ? world_names : [];
    const valid = names.filter(n => all.includes(n));
    names.filter(n => !all.includes(n)).forEach(n => warnMissing(`世界书「${n}」`));
    if (sameSet(valid, readWorld())) return false;
    const indexes = valid.map(n => String(all.indexOf(n)));
    $('#world_info').val(indexes).trigger('change');
    return true;
}

async function applyItem(item, value) {
    switch (item) {
        case 'preset': return applyPresets(value);
        case 'regex': return applyRegex(value);
        case 'theme': return applyTheme(value);
        case 'world': return applyWorld(value);
    }
    return false;
}

/* ------------------------------------------------------------------ */
/* 预设内嵌正则：判断切换后要不要重载聊天                                    */
/* ------------------------------------------------------------------ */

let regexEngine = null;
async function countActivePresetRegex() {
    try {
        regexEngine ??= await import('../../regex/engine.js');
        const scripts = regexEngine.getScriptsByType(regexEngine.SCRIPT_TYPES.PRESET, { allowedOnly: true });
        return scripts.filter(s => !s.disabled).length;
    } catch {
        return 1; // 读不到就保守处理：当作有
    }
}

/** 自动切换期间，屏蔽酒馆「重新加载聊天以使正则生效」的提示（我们会自己重载） */
async function withMutedReloadToast(fn) {
    const original = toastr.info;
    const phrases = ['Reload the chat for regex to take effect'];
    try {
        const translated = ctx().translate?.('Reload the chat for regex to take effect');
        if (translated) phrases.push(translated);
    } catch { /* ignore */ }
    toastr.info = function (message, ...rest) {
        const text = String(message ?? '');
        if (phrases.some(p => text.includes(p))) return;
        return original.call(this, message, ...rest);
    };
    try {
        return await fn();
    } finally {
        setTimeout(() => { toastr.info = original; }, 500);
    }
}

/* ------------------------------------------------------------------ */
/* 绑定的读写与解析                                                       */
/* ------------------------------------------------------------------ */

function getChatBinding() {
    const binding = ctx().chatMetadata?.[MODULE];
    return binding && binding.items ? binding : null;
}

function getCharBinding() {
    const key = charKey();
    if (!key) return null;
    const binding = settings().characters[key];
    return binding && binding.items ? binding : null;
}

function resolveBindings() {
    const chat = getChatBinding();
    const char = getCharBinding();
    const result = {};
    for (const item of ITEMS) {
        if (chat?.items?.[item] && chat.values?.[item] !== undefined) {
            result[item] = { value: chat.values[item], source: 'chat' };
        } else if (char?.items?.[item] && char.values?.[item] !== undefined) {
            result[item] = { value: char.values[item], source: 'char' };
        }
    }
    return result;
}

function currentDraft() {
    return Object.fromEntries(ITEMS.map(i => [i, readItem(i)]));
}

function makeBinding(items, draft) {
    const values = {};
    for (const item of items) values[item] = structuredClone(draft?.[item] ?? readItem(item));
    if (values.preset?.toggles?.entries) delete values.preset.toggles.entries;
    return {
        items: Object.fromEntries(ITEMS.map(i => [i, items.includes(i)])),
        values,
        updatedAt: Date.now(),
    };
}

function markBound(items) {
    const s = settings();
    for (const item of items) {
        if (!s.activeBound[item] && s.freeState[item] === undefined) s.freeState[item] = readItem(item);
        s.activeBound[item] = true;
    }
}

async function bindChat(items, draft = null) {
    if (!chatId()) return toastr.warning('先打开一个聊天。', '归于一');
    if (!items.length) return toastr.warning('至少勾选一项。', '归于一');
    markBound(items);
    ctx().chatMetadata[MODULE] = makeBinding(items, draft);
    await ctx().saveMetadata();
    save();
    toastr.success(`已绑定到这个聊天：${items.map(i => ITEM_LABEL[i]).join('、')}`, '归于一');
    await runApply({ reason: 'bind' });
}

async function bindChar(items, draft = null) {
    const key = charKey();
    if (!key) return toastr.warning('先打开一个角色或群聊。', '归于一');
    if (!items.length) return toastr.warning('至少勾选一项。', '归于一');
    markBound(items);
    settings().characters[key] = makeBinding(items, draft);
    save();
    toastr.success(`已设为「${charName()}」的默认：${items.map(i => ITEM_LABEL[i]).join('、')}`, '归于一');
    await runApply({ reason: 'bind' });
}

async function unbindChat() {
    if (!getChatBinding()) return;
    delete ctx().chatMetadata[MODULE];
    await ctx().saveMetadata();
    await runApply({ reason: 'unbind' });
}

async function unbindChar() {
    const key = charKey();
    if (!key || !settings().characters[key]) return;
    delete settings().characters[key];
    save();
    await runApply({ reason: 'unbind' });
}

/* ------------------------------------------------------------------ */
/* 核心：切换聊天时应用                                                    */
/* ------------------------------------------------------------------ */

let lastContextKey = null;

async function applyAll() {
    const s = settings();
    const changed = {};
    if (!s.enabled || !chatId()) return changed;

    // 同一个聊天被重载（切正则、改设置时酒馆会自己重载）不算「换聊天」
    const key = contextKey();
    const enteredNewChat = key !== lastContextKey;
    lastContextKey = key;

    const resolved = resolveBindings();
    const presetRegexBefore = await countActivePresetRegex();
    let presetNameSwitched = false;

    await withMutedReloadToast(async () => {
        for (const item of ITEMS) {
            const target = resolved[item];
            if (target) {
                // 第一次被绑定接管时，记下原来的设置
                if (!s.activeBound[item]) {
                    s.freeState[item] = readItem(item);
                    s.activeBound[item] = true;
                }
                changed[item] = await applyItem(item, target.value);
                if (item === 'preset') presetNameSwitched ||= lastPresetNameChanged;
            } else if (s.activeBound[item]) {
                // 离开绑定，恢复原来的设置
                s.activeBound[item] = false;
                if (s.freeState[item] !== undefined) {
                    changed[item] = await applyItem(item, s.freeState[item]);
                    if (item === 'preset') presetNameSwitched ||= lastPresetNameChanged;
                }
            } else if (enteredNewChat) {
                // 一直没被绑定：每次进入新聊天时记住你现在的设置
                s.freeState[item] = readItem(item);
            }
        }
    });

    if (changed.preset && presetNameSwitched) {
        const presetRegexAfter = await countActivePresetRegex();
        changed.presetRegex = presetRegexBefore > 0 || presetRegexAfter > 0;
    }
    save();
    return changed;
}

let chain = Promise.resolve();
let reloadedFor = null;

function runApply({ reason = 'chat' } = {}) {
    chain = chain.then(async () => {
        const id = contextKey();
        const allowReload = reloadedFor !== id;
        reloadedFor = null;

        const changed = await applyAll();
        const names = ITEMS.filter(i => changed[i]).map(i => ITEM_LABEL[i]);
        const s = settings();

        if (names.length && s.toast && reason === 'chat') {
            toastr.info(`已切换：${names.join('、')}`, '归于一', { timeOut: 1500 });
        }

        const needReload = changed.regex || changed.presetRegex;
        if (needReload && s.reloadChat && allowReload && id && (ctx().chat?.length ?? 0) > 0) {
            reloadedFor = id;
            // 放到队列外执行，避免和重载触发的事件互相等待
            setTimeout(() => ctx().reloadCurrentChat(), 0);
        }
        refreshPanels();
    }).catch(error => console.error(LOG, error));
    return chain;
}

/* ------------------------------------------------------------------ */
/* 界面                                                                 */
/* ------------------------------------------------------------------ */

function describe(item, value) {
    if (value === undefined || value === null) return '—';
    switch (item) {
        case 'preset': {
            const { names, toggles } = normalizePreset(value);
            const entries = Object.entries(names);
            let text = entries.length === 1 ? entries[0][1]
                : (entries.map(([k, n]) => `${KIND_LABEL[k] ?? k}：${n}`).join('；') || '—');
            if (toggles?.map) {
                const all = Object.values(toggles.map);
                text += `（条目开 ${all.filter(Boolean).length}/${all.length}）`;
            }
            return text;
        }
        case 'regex': {
            const byId = new Map(globalRegexScripts().map(s => [s.id, s.scriptName]));
            const on = (value.enabled ?? []).map(id => byId.get(id)).filter(Boolean);
            const total = (value.known ?? []).filter(id => byId.has(id)).length;
            if (!total) return '没有全局正则';
            return `开 ${on.length}/${total}` + (on.length ? `：${on.join('、')}` : '');
        }
        case 'theme': return value || '—';
        case 'world': return value.length ? value.join('、') : '全部关闭';
    }
    return String(value);
}

function bindingBlock(binding, emptyText) {
    if (!binding) return `<div class="cb-empty">${escapeHtml(emptyText)}</div>`;
    const rows = ITEMS.filter(i => binding.items?.[i]).map(i => `
        <div class="cb-row">
            <span class="cb-label">${ITEM_LABEL[i]}</span>
            <span class="cb-value">${escapeHtml(describe(i, binding.values?.[i]))}</span>
        </div>`).join('');
    const time = binding.updatedAt ? new Date(binding.updatedAt).toLocaleString() : '';
    return rows + (time ? `<div class="cb-time">绑定于 ${escapeHtml(time)}</div>` : '');
}

function presetKinds() {
    const api = currentApiId();
    const kinds = [api, ...(api !== 'openai' ? TEXT_PRESET_KINDS : [])];
    return kinds.filter(k => ctx().getPresetManager(k));
}

function optionList(values, selected) {
    const list = [...values];
    if (selected && !list.includes(selected)) list.unshift(selected);
    return list.map(v => `<option value="${escapeHtml(v)}"${v === selected ? ' selected' : ''}>${escapeHtml(v)}</option>`).join('');
}

function editorHtml(item, draft) {
    switch (item) {
        case 'theme': {
            const themes = $('#themes option').toArray().map(o => o.value).filter(Boolean);
            return `<select class="text_pole cb-select" data-edit="theme">${optionList(themes, draft.theme)}</select>`;
        }
        case 'preset': {
            const names = normalizePreset(draft.preset).names;
            const selects = presetKinds().map(kind => {
                const list = ctx().getPresetManager(kind).getAllPresets();
                const label = presetKinds().length > 1 ? `<div class="cb-mini">${KIND_LABEL[kind] ?? kind}</div>` : '';
                return `${label}<select class="text_pole cb-select" data-edit="preset" data-kind="${escapeHtml(kind)}">${optionList(list, names?.[kind])}</select>`;
            }).join('');
            return selects + (pmReady() ? '<div data-toggles-host></div>' : '');
        }
        case 'world': {
            const all = Array.isArray(world_names) ? world_names : [];
            if (!all.length) return '<div class="cb-empty">还没有世界书</div>';
            const chosen = new Set(draft.world ?? []);
            const rows = all.map(name => `
                <label class="cb-check"><input type="checkbox" class="cb-switch" data-edit="world" value="${escapeHtml(name)}" ${chosen.has(name) ? 'checked' : ''}><span class="fa-solid unum-toggle"></span><span>${escapeHtml(name)}</span></label>`).join('');
            return `<details class="cb-details"><summary data-summary="world">${escapeHtml(worldSummary(draft.world))}</summary><div class="cb-check-list">${rows}</div></details>`;
        }
        case 'regex': {
            const scripts = globalRegexScripts();
            if (!scripts.length) return '<div class="cb-empty">没有全局正则</div>';
            const on = new Set(draft.regex?.enabled ?? []);
            const rows = scripts.map(sc => `
                <label class="cb-check"><input type="checkbox" class="cb-switch" data-edit="regex" value="${escapeHtml(sc.id)}" ${on.has(sc.id) ? 'checked' : ''}><span class="fa-solid unum-toggle"></span><span>${escapeHtml(sc.scriptName || '(未命名)')}</span></label>`).join('');
            return `<details class="cb-details"><summary data-summary="regex">${escapeHtml(regexSummary(draft.regex))}</summary>
                <div class="cb-check-actions"><span data-regex-all="1">全开</span><span data-regex-all="0">全关</span></div>
                <div class="cb-check-list">${rows}</div></details>`;
        }
    }
    return '';
}

function togglesHtml(draft) {
    const { toggles } = normalizePreset(draft.preset);
    if (!toggles) return '';
    const entries = toggles.entries ?? [];
    if (!entries.length) return '<div class="cb-empty">这个预设没有可开关的条目</div>';
    const rows = entries.map(e => `
        <label class="cb-check"><input type="checkbox" class="cb-switch" data-edit="toggle" value="${escapeHtml(e.id)}" ${toggles.map[e.id] ? 'checked' : ''}><span class="fa-solid unum-toggle"></span><span>${escapeHtml(e.name)}</span></label>`).join('');
    return `<details class="cb-details"><summary data-summary="toggle">${escapeHtml(toggleSummary(toggles))}</summary>
        <div class="cb-check-list">${rows}</div></details>`;
}

function toggleSummary(toggles) {
    const all = Object.values(toggles?.map ?? {});
    return `条目开关：开 ${all.filter(Boolean).length}/${all.length}`;
}

/** 给面板用：带上条目名字，方便显示 */
function draftToggles(presetName) {
    const current = ctx().getPresetManager('openai')?.getSelectedPresetName();
    const entries = presetName === current ? currentPromptEntries() : savedPromptEntries(presetName);
    return { preset: presetName, map: Object.fromEntries(entries.map(e => [e.id, e.enabled])), entries };
}

function worldSummary(value) {
    return describe('world', value ?? []);
}

function regexSummary(value) {
    const total = globalRegexScripts().length;
    const on = (value?.enabled ?? []).filter(id => globalRegexScripts().some(s => s.id === id)).length;
    return `开 ${on}/${total}`;
}

function renderPanel(root) {
    const s = settings();
    const id = chatId();
    const resolved = resolveBindings();
    const chatBinding = getChatBinding();
    const charBinding = getCharBinding();
    const sourceText = { chat: '跟随聊天绑定', char: '跟随角色默认' };
    const draft = currentDraft();
    if (pmReady()) {
        const preset = normalizePreset(draft.preset);
        draft.preset = { names: preset.names, toggles: draftToggles(preset.names.openai) };
    }
    root._draft = draft;

    const editors = ITEMS.map(item => `
        <div class="cb-item">
            <label class="cb-item-head">
                <input type="checkbox" class="cb-switch" data-item="${item}" ${s.lastItems[item] ? 'checked' : ''}><span class="fa-solid unum-toggle"></span>
                <span class="cb-label">${ITEM_LABEL[item]}</span>
                ${resolved[item] ? `<span class="cb-tag">${sourceText[resolved[item].source]}</span>` : ''}
            </label>
            <div class="cb-editor">${editorHtml(item, draft)}</div>
        </div>`).join('');

    root.innerHTML = `
        <div class="cb-head">
            <div class="cb-title"><i class="fa-solid fa-link"></i> 归于一</div>
            <div class="cb-sub">${id ? `${escapeHtml(charName())} ｜ ${escapeHtml(id)}` : '还没有打开聊天：先点开一个角色的聊天再来绑定'}</div>
        </div>

        <div class="cb-section">
            <div class="cb-section-title">选择配置 <small>勾选要绑定的项目，在下面选好要用的</small></div>
            ${editors}
            <div class="cb-buttons">
                <div class="menu_button${id ? '' : ' disabled'}" data-action="bind-chat"><i class="fa-solid fa-comment"></i> 绑定到这个聊天</div>
                <div class="menu_button${id ? '' : ' disabled'}" data-action="bind-char"><i class="fa-solid fa-user"></i> 设为这个角色的默认</div>
            </div>
        </div>

        ${id ? `
        <div class="cb-section">
            <div class="cb-section-title">这个聊天的绑定</div>
            ${bindingBlock(chatBinding, '未绑定')}
            ${chatBinding ? '<div class="cb-buttons"><div class="menu_button cb-danger" data-action="unbind-chat">解除聊天绑定</div></div>' : ''}
        </div>

        <div class="cb-section">
            <div class="cb-section-title">「${escapeHtml(charName())}」的默认绑定 <small>这个角色所有没单独绑定的聊天都用它</small></div>
            ${bindingBlock(charBinding, '未设置')}
            ${charBinding ? '<div class="cb-buttons"><div class="menu_button cb-danger" data-action="unbind-char">解除角色默认</div></div>' : ''}
        </div>` : ''}

        <div class="cb-note">
            优先级：聊天绑定 &gt; 角色默认 &gt; 你在没绑定的聊天里的设置（离开绑定聊天时会自动恢复）。<br>
            角色专属的局部正则、聊天世界书本来就跟着角色/聊天走，不需要在这里绑。
        </div>`;

    const renderToggles = () => {
        const host = root.querySelector('[data-toggles-host]');
        if (!host) return;
        host.innerHTML = togglesHtml(draft);
        host.querySelectorAll('input[data-edit="toggle"]').forEach(box => box.addEventListener('change', () => {
            draft.preset.toggles.map[box.value] = box.checked;
            const sum = host.querySelector('[data-summary="toggle"]');
            if (sum) sum.textContent = toggleSummary(draft.preset.toggles);
            tick('preset');
        }));
    };

    const picked = () => ITEMS.filter(i => root.querySelector(`input[data-item="${i}"]`)?.checked);
    const tick = (item) => {
        const box = root.querySelector(`input[data-item="${item}"]`);
        if (box && !box.checked) {
            box.checked = true;
            s.lastItems[item] = true;
            save();
        }
    };
    const syncWorld = () => {
        draft.world = [...root.querySelectorAll('input[data-edit="world"]:checked')].map(x => x.value);
        const sum = root.querySelector('[data-summary="world"]');
        if (sum) sum.textContent = worldSummary(draft.world);
    };
    const syncRegex = () => {
        draft.regex = {
            known: globalRegexScripts().map(sc => sc.id),
            enabled: [...root.querySelectorAll('input[data-edit="regex"]:checked')].map(x => x.value),
        };
        const sum = root.querySelector('[data-summary="regex"]');
        if (sum) sum.textContent = regexSummary(draft.regex);
    };

    root.querySelectorAll('input[data-item]').forEach(input => {
        input.addEventListener('change', () => {
            s.lastItems[input.dataset.item] = input.checked;
            save();
        });
    });
    root.querySelectorAll('select[data-edit="theme"]').forEach(sel => sel.addEventListener('change', () => {
        draft.theme = sel.value;
        tick('theme');
    }));
    root.querySelectorAll('select[data-edit="preset"]').forEach(sel => sel.addEventListener('change', () => {
        const preset = normalizePreset(draft.preset);
        const names = { ...preset.names, [sel.dataset.kind]: sel.value };
        const toggles = sel.dataset.kind === 'openai' && pmReady() ? draftToggles(sel.value) : preset.toggles;
        draft.preset = { names, toggles };
        renderToggles();
        tick('preset');
    }));
    renderToggles();
    root.querySelectorAll('input[data-edit="world"]').forEach(box => box.addEventListener('change', () => {
        syncWorld();
        tick('world');
    }));
    root.querySelectorAll('input[data-edit="regex"]').forEach(box => box.addEventListener('change', () => {
        syncRegex();
        tick('regex');
    }));
    root.querySelectorAll('[data-regex-all]').forEach(btn => btn.addEventListener('click', () => {
        const on = btn.dataset.regexAll === '1';
        root.querySelectorAll('input[data-edit="regex"]').forEach(box => { box.checked = on; });
        syncRegex();
        tick('regex');
    }));

    root.querySelectorAll('[data-action]').forEach(button => {
        button.addEventListener('click', async () => {
            if (button.classList.contains('disabled')) return;
            switch (button.dataset.action) {
                case 'bind-chat': await bindChat(picked(), draft); break;
                case 'bind-char': await bindChar(picked(), draft); break;
                case 'unbind-chat': await unbindChat(); break;
                case 'unbind-char': await unbindChar(); break;
            }
            renderPanel(root);
        });
    });
}

const openPanels = new Set();
function refreshPanels() {
    for (const root of openPanels) {
        if (root.isConnected) renderPanel(root);
        else openPanels.delete(root);
    }
}

/** 读取预设面板里原生开关的颜色，让面板里的开关和它一模一样（跟随主题） */
function syncNativeToggleLook(root) {
    const list = document.getElementById('completion_prompt_manager_list');
    if (!list) return;
    const on = list.querySelector('.completion_prompt_manager_prompt:not(.completion_prompt_manager_prompt_disabled) .prompt-manager-toggle-action');
    const off = list.querySelector('.completion_prompt_manager_prompt_disabled .prompt-manager-toggle-action');
    if (on) root.style.setProperty('--unum-on-color', getComputedStyle(on).color);
    if (off) root.style.setProperty('--unum-off-color', getComputedStyle(off).color);
}

async function openPopup() {
    const c = ctx();
    const root = document.createElement('div');
    root.classList.add('unum-panel');
    syncNativeToggleLook(root);
    renderPanel(root);
    openPanels.add(root);
    const popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', { okButton: '关闭', wide: false, allowVerticalScrolling: true });
    await popup.show();
    openPanels.delete(root);
}

function addSettingsUi() {
    const s = settings();
    const html = `
    <div class="unum-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>归于一</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label"><input type="checkbox" id="unum_enabled"> 启用自动切换</label>
                <label class="checkbox_label"><input type="checkbox" id="unum_reload"> 正则变化时自动重载聊天（让正则美化立刻生效）</label>
                <label class="checkbox_label"><input type="checkbox" id="unum_toast"> 切换时显示提示</label>
                <div class="menu_button" id="unum_open"><i class="fa-solid fa-link"></i> 打开绑定面板</div>
                <small>也可以点输入框左边的魔杖菜单 →「归于一」。</small>
            </div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#unum_enabled').prop('checked', s.enabled).on('input', function () {
        s.enabled = !!this.checked;
        save();
        if (s.enabled) runApply();
    });
    $('#unum_reload').prop('checked', s.reloadChat).on('input', function () {
        s.reloadChat = !!this.checked;
        save();
    });
    $('#unum_toast').prop('checked', s.toast).on('input', function () {
        s.toast = !!this.checked;
        save();
    });
    $('#unum_open').on('click', openPopup);
}

function addWandButton() {
    const tryAdd = () => {
        if (document.getElementById('unum_wand')) return true;
        const menu = document.getElementById('extensionsMenu');
        if (!menu) return false;
        const button = $(`
            <div id="unum_wand" class="list-group-item flex-container flexGap5 interactable" tabindex="0" title="归于一">
                <div class="fa-solid fa-link extensionsMenuExtensionButton"></div>
                <span>归于一</span>
            </div>`);
        button.on('click', openPopup);
        $(menu).append(button);
        return true;
    };
    if (tryAdd()) return;
    // 有的酒馆版本（如 TauriTavern）魔杖菜单出现得比扩展晚，等它出现再加
    const observer = new MutationObserver(() => { if (tryAdd()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 60000);
}

function addSlashCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = c;
    if (!SlashCommandParser || !SlashCommand) return;

    const parseItems = (text) => {
        const map = { 预设: 'preset', 正则: 'regex', 主题: 'theme', 美化: 'theme', 世界书: 'world' };
        const parts = String(text ?? '').split(/[\s,，、]+/).filter(Boolean).map(p => map[p] ?? p.toLowerCase());
        const items = parts.filter(p => ITEMS.includes(p));
        return items.length ? items : [...ITEMS];
    };
    const itemsArg = () => SlashCommandArgument.fromProps({
        description: '要绑定的项目（preset regex theme world，或 预设 正则 主题 世界书），不填就是全部',
        typeList: [ARGUMENT_TYPE.STRING],
        isRequired: false,
    });

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'bind-chat',
        callback: async (_, text) => { await bindChat(parseItems(text)); refreshPanels(); return ''; },
        unnamedArgumentList: [itemsArg()],
        helpString: '把当前的预设/正则/主题/世界书绑定到这个聊天。',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'bind-char',
        callback: async (_, text) => { await bindChar(parseItems(text)); refreshPanels(); return ''; },
        unnamedArgumentList: [itemsArg()],
        helpString: '把当前的预设/正则/主题/世界书设为这个角色的默认。',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'unbind-chat',
        callback: async () => { await unbindChat(); return ''; },
        helpString: '解除这个聊天的绑定。',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'unbind-char',
        callback: async () => { await unbindChar(); return ''; },
        helpString: '解除这个角色的默认绑定。',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'unum',
        callback: async () => { openPopup(); return ''; },
        helpString: '打开「归于一」面板。',
    }));
}

jQuery(async () => {
    settings();
    addSettingsUi();
    addWandButton();
    addSlashCommands();

    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.CHAT_CHANGED, () => runApply({ reason: 'chat' }));
    eventSource.on(eventTypes.CHARACTER_DELETED, (data) => {
        const avatar = data?.character?.avatar;
        if (avatar && settings().characters[`char:${avatar}`]) {
            delete settings().characters[`char:${avatar}`];
            save();
        }
    });

    console.log(LOG, 'loaded');
});
