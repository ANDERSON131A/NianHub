// registry.test.js — 4CC 的唯一登記表(4.7(b)):名稱不重複、可否略過、工作常數表與登記表一致
import './_no-net.js';        // 離線守衛
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { BOX_REGISTRY, LAYOUT_VERSION, LEGACY_LAYOUT_VERSION, isRegistered, isSkippable } from '../src/core/box/registry.js';
import { BOX_TYPE } from '../src/core/box/ContextBoxFile.js';
import { isValidFourCC } from '../src/core/box/HeaderParser.js';
import protocol, { FRAME, JSON_BOX, FIXD_BOX, OPTX_BOX } from '../src/core/transport/protocol.js';

test('4CC 登記表:名稱全部是合法的 4CC、不重複、每個都有版次與一句話的定位', () => {
    const names = Object.keys(BOX_REGISTRY);
    assert.ok(names.length >= 30, `登記表有 ${names.length} 個名字(版次 2 之後應該更多)`);
    for (const name of names) {
        assert.match(name, /^[A-Z0-9]{4}$/, `${name} 必須是 4 個大寫英數`);
        assert.ok(isValidFourCC(Buffer.from(name, 'ascii')), `${name} 必須過表頭解析器的 4CC 檢查`);
        const entry = BOX_REGISTRY[name];
        assert.ok([1, 2].includes(entry.since), `${name} 的版次必須是 1 或 2`);
        assert.equal(typeof entry.skippable, 'boolean', `${name} 要標明可否略過`);
        assert.ok(entry.what.length >= 4, `${name} 要有一句話的定位`);
    }
    // 用過的名字不回收再用:這份名單就是紀錄 —— 拿掉或改名都會被這裡抓到
    assert.deepEqual([...names].sort(), [
        'ACKN', 'ACTV', 'AEND', 'APND', 'AUDI', 'CBOX', 'CHKS', 'DLVR', 'FIXD', 'GATE', 'GDEC', 'HELO',
        'INGT', 'IMPX', 'JSON', 'META', 'MSID', 'OPTX', 'ORGN', 'PING', 'PONG', 'PMET', 'QRES',
        'QURY', 'REGP', 'RETO', 'RPLY', 'SHUT', 'TINF', 'TMDH', 'TMDT', 'TMSG', 'TEXT', 'TOPC', 'UNRG'
    ].sort());
});

test('工作常數表是登記表的子集;兩種版次、可否略過都標對', () => {
    // 檔案層的 BOX_TYPE
    for (const [name, fourCC] of Object.entries(BOX_TYPE)) {
        assert.ok(isRegistered(fourCC), `BOX_TYPE.${name}(${fourCC}) 在登記表上`);
    }
    // 控制幀與幀層的箱
    for (const frame of Object.values(FRAME)) assert.ok(isRegistered(frame), `幀 ${frame} 在登記表上`);
    for (const box of [JSON_BOX, FIXD_BOX, OPTX_BOX]) assert.ok(isRegistered(box), `${box} 在登記表上`);
    // 版次:現行寫入 2,兼容讀 1
    assert.equal(LAYOUT_VERSION, 2);
    assert.equal(LEGACY_LAYOUT_VERSION, 1);
    // 不可略過的:導覽的根幹與版次 2 的必備箱
    for (const name of ['CBOX', 'META', 'TMDH', 'TEXT', 'FIXD']) {
        assert.equal(isSkippable(name), false, `${name} 不可略過`);
    }
    // 可略過的:選填箱與保留幀
    for (const name of ['MSID', 'RETO', 'AEND', 'ORGN', 'ACTV', 'PMET', 'TMDT', 'JSON', 'OPTX', 'CHKS', 'IMPX']) {
        assert.equal(isSkippable(name), true, `${name} 可略過`);
    }
    // 版次 2 起只讀不寫的兩個舊箱
    assert.equal(BOX_REGISTRY.TMDT.since, 1);
    assert.equal(BOX_REGISTRY.JSON.since, 1);
    assert.equal(BOX_REGISTRY.TEXT.since, 2);
    // protocol 的預設匯出帶著版次
    assert.equal(protocol.LAYOUT_VERSION, LAYOUT_VERSION);
});
