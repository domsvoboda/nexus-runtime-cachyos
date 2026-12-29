import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {project} from './inputs.mjs';

test('NoCode package startup protects pre-existing local progress', () => {
    const result = execFileSync('python3', ['-IB', project + '/tests/nocode-saves.py'], {encoding: 'utf8', timeout: 10000});
    assert.match(result, /PASS manifest dispatch/);
    if (process.arch === 'x64') assert.match(result, /PASS local-only warning/);
});
