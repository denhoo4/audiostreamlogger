const { test } = require('node:test');
const assert = require('node:assert');
const { planTick } = require('../claim');

test('planTick: empty pending set is idle', () => {
    assert.deepStrictEqual(planTick({ pending: [] }), { claim: null, skip: [] });
});

test('planTick: a single pending job is claimed, nothing skipped', () => {
    assert.deepStrictEqual(planTick({ pending: [{ id: 7 }] }), {
        claim: 7,
        skip: [],
    });
});

test('planTick: other job types wait, they are not skipped', () => {
    const pending = [{ id: 1, type: 'cleaner' }, { id: 2, type: 'peakfilegenerator' }, { id: 3, type: 'videofinalize' }];
    assert.deepStrictEqual(planTick({ pending }), { claim: 1, skip: [] });
});

test('planTick: a second job of a waiting type is skipped as busy', () => {
    const pending = [{ id: 1, type: 'cleaner' }, { id: 2, type: 'videofinalize' }, { id: 3, type: 'cleaner' }, { id: 4, type: 'videofinalize' }];
    assert.deepStrictEqual(planTick({ pending }), { claim: 1, skip: [3, 4] });
});
