const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '../public/music/app.js'), 'utf8');

function extractFunction(signature) {
    const start = appSource.indexOf(signature);
    assert.ok(start >= 0, `expected to find ${signature}`);
    const rest = appSource.slice(start + 1);
    const end = rest.search(/\n(?:async )?function /);
    return end >= 0 ? appSource.slice(start, start + 1 + end) : appSource.slice(start);
}

const quietConsole = { log() {}, warn() {}, error() {} };

test('fetchSettingsFromServer updates window.settings so triggerServerCache sees server enableOnlyDownloadMode=false', async () => {
    const storage = new Map([['lx_sync_user', 'perly']]);
    let sentCachePayload = null;

    const initialSettings = {
        enableOnlyDownloadMode: true,
        enableServerCache: true,
        enableServerLyricCache: true,
        embedLyricToFile: true,
        saveAccountSettingsToFile: true,
    };

    const windowObj = {
        settings: initialSettings,
        lx_config: { 'user.enablePublicRestriction': false },
    };

    const context = vm.createContext({
        window: windowObj,
        currentListData: { username: 'perly' },
        normalizeStoredSettings: (s) => ({ ...s }),
        localStorage: {
            getItem: (k) => storage.get(k) ?? null,
            setItem: (k, v) => storage.set(k, String(v)),
        },
        getUserAuthHeaders: () => ({ 'x-user-name': 'perly' }),
        syncSettingsUI() {},
        setupNetworkListAutoCheck() {},
        showSuccess() {},
        console: quietConsole,
        fetch: async (url, options) => {
            if (url === '/api/user/settings') {
                return {
                    ok: true,
                    json: async () => ({
                        enableOnlyDownloadMode: false,
                        preferredQuality: '320k',
                    }),
                };
            }
            if (url === '/api/music/cache/download') {
                sentCachePayload = JSON.parse(options.body);
                return { ok: true, json: async () => ({ success: true }) };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        },
    });

    vm.runInContext(
        `let settings = ${JSON.stringify(initialSettings)}; window.settings = settings;\n` +
        extractFunction('async function fetchSettingsFromServer(') + '\n' +
        extractFunction('async function triggerServerCache('),
        context,
    );

    await context.fetchSettingsFromServer();
    assert.equal(context.window.settings.enableOnlyDownloadMode, false);
    assert.equal(context.window.settings.preferredQuality, '320k');

    await context.triggerServerCache({ id: 'wy_1440547245', name: '残月' }, 'https://audio.example/canyue.mp3', '320k');
    assert.ok(sentCachePayload, 'expected triggerServerCache to post /api/music/cache/download');
    assert.equal(sentCachePayload.enableOnlyDownloadMode, false);
});

test('loadSettings keeps window.settings synchronized with localStorage', () => {
    const initialSettings = {
        enableOnlyDownloadMode: true,
        preferredQuality: 'flac',
    };
    const windowObj = { settings: initialSettings };

    const context = vm.createContext({
        window: windowObj,
        normalizeStoredSettings: (s) => ({ ...s }),
        localStorage: {
            getItem: (k) => (k === 'lx_settings' ? JSON.stringify({ enableOnlyDownloadMode: false, preferredQuality: '320k' }) : null),
        },
        syncSettingsUI() {},
        setupNetworkListAutoCheck() {},
        syncServerNetworkListUpdates: undefined,
        console: quietConsole,
    });

    vm.runInContext(
        `let settings = ${JSON.stringify(initialSettings)}; window.settings = settings;\n` +
        extractFunction('function loadSettings('),
        context,
    );

    context.loadSettings();
    assert.equal(context.window.settings.enableOnlyDownloadMode, false);
    assert.equal(context.window.settings.preferredQuality, '320k');
});
