'use strict';

// 结构性守卫：拆模块时最容易犯的错是「文件没被加载」或「加载顺序漂移」——
// 这类问题在 vm 单测里完全看不出来，只会在真实浏览器里炸。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

function scriptsOf(htmlFile) {
    const html = read(htmlFile);
    return [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
}

function importScriptsOf(source) {
    const out = [];
    for (const call of source.matchAll(/importScripts\(([\s\S]*?)\)/g)) {
        for (const p of call[1].matchAll(/['"]([^'"]+)['"]/g)) out.push(p[1]);
    }
    return out;
}

test('manifest 引用的文件都存在', () => {
    const manifest = JSON.parse(read('manifest.json'));
    const refs = [
        manifest.background && manifest.background.service_worker,
        manifest.action && manifest.action.default_popup,
        ...Object.values(manifest.icons || {})
    ];

    for (const cs of manifest.content_scripts || []) {
        refs.push(...(cs.js || []), ...(cs.css || []));
    }

    for (const ref of refs.filter(Boolean)) {
        assert.ok(exists(ref), `manifest 引用了不存在的文件: ${ref}`);
    }
});

test('html 里的脚本都存在', () => {
    for (const file of ['popup.html', 'offscreen.html']) {
        for (const src of scriptsOf(file)) {
            assert.ok(exists(src), `${file} 引用了不存在的脚本: ${src}`);
        }
    }
});

test('background 的 importScripts 路径都存在', () => {
    const list = importScriptsOf(read('background.js'));
    assert.ok(list.length > 0, 'background.js 应当通过 importScripts 加载 shared/*');
    for (const rel of list) {
        assert.ok(exists(rel), `importScripts 引用了不存在的文件: ${rel}`);
    }
});

test('shared 模块不碰浏览器扩展 API，可被 require', () => {
    const dir = path.join(ROOT, 'shared');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    assert.ok(files.length > 0);

    for (const name of files) {
        const src = read(path.join('shared', name));
        assert.ok(!/\bchrome\./.test(src), `shared/${name} 不应使用 chrome.*`);
        assert.ok(!/\bdocument\./.test(src), `shared/${name} 不应使用 document.*`);
    }
});

test('shared 模块的双模式导出一致（浏览器全局 vs require）', () => {
    const dir = path.join(ROOT, 'shared');

    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
        const rel = path.join('shared', name);
        const src = read(rel);
        const ns = (src.match(/global\.(\w+)\s*=/) || [])[1];
        assert.ok(ns, `shared/${name} 应通过 global.<命名空间> 暴露，便于浏览器与 Node 共用`);

        const sandbox = { console, URL, atob, btoa };
        vm.createContext(sandbox);
        vm.runInContext(src, sandbox, { filename: rel });

        const browserKeys = Object.keys(sandbox[ns] || {}).sort();
        assert.ok(browserKeys.length > 0, `shared/${name} 的 ${ns} 为空`);

        const required = require(path.join(ROOT, rel));
        assert.deepEqual(Object.keys(required).sort(), browserKeys,
            `shared/${name} 在浏览器与 Node 暴露的 key 不一致`);
    }
});
