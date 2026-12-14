const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const MARKER = 'H Product:Blackbox flight data recorder by Nicholas Sherlock\n';

function setup(globals = {}) {
    let input;
    const context = vm.createContext({
        require, console,
        confirm: () => true,
        FlightLogParser: {prototype: {FLIGHT_LOG_START_MARKER: Buffer.from(MARKER)}},
        document: {
            createElement() {
                const listeners = {};
                input = {
                    style: {}, attributes: {}, value: '',
                    setAttribute(name, value) { this.attributes[name] = value; },
                    addEventListener(name, callback) { listeners[name] = callback; },
                    remove() {},
                    click() {},
                    emit(name) { listeners[name](); },
                };
                return input;
            },
            body: {appendChild() {}},
        },
        ...globals,
    });
    for (const file of ['datastream.js', 'flightlog_index.js', 'log_splitter.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'), context);
    }
    return {context, get input() { return input; }};
}

test('each log becomes a numbered file holding exactly its own bytes', () => {
    const {context} = setup();
    const logs = [MARKER + 'first\x00\xff', MARKER + 'second', MARKER + 'third'];
    const data = new Uint8Array(Buffer.from('junk' + logs.join(''), 'latin1'));
    const parts = context.splitLogFile('LOG.001.BBL', data);

    assert.deepEqual(Array.from(parts, (p) => p.name), ['LOG.001_01.BBL', 'LOG.001_02.BBL', 'LOG.001_03.BBL']);
    assert.deepEqual(Array.from(parts, (p) => Buffer.from(p.data).toString('latin1')), logs);
});

test('a source name holding path separators cannot leave the chosen folder', () => {
    const {context} = setup();
    const data = new Uint8Array(Buffer.from(MARKER + 'a' + MARKER + 'b'));
    const parts = context.splitLogFile('..\\up/flights.bbl', data);

    assert.deepEqual(Array.from(parts, (p) => p.name), ['.._up_flights_01.bbl', '.._up_flights_02.bbl']);
});

test('the folder dialog starts beside the source, and existing files need confirmation', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-split-'));
    try {
        let answer = false;
        const app = setup({confirm: () => answer});
        const pending = app.context.pickSplitFolder({path: path.join(directory, 'flights.bbl')});
        assert.equal(app.input.attributes.nwdirectory, '');
        assert.equal(app.input.attributes.nwworkingdir, directory);
        app.input.value = directory;
        app.input.emit('change');
        const target = await pending;

        const existing = path.join(directory, 'flights_02.bbl');
        fs.writeFileSync(existing, 'keep me');
        const parts = [
            {name: 'flights_01.bbl', data: new Uint8Array([1, 2])},
            {name: 'flights_02.bbl', data: new Uint8Array([9, 3, 4]).subarray(1)},
        ];

        assert.equal(await app.context.writeSplitLogs(parts, target), false);
        assert.equal(fs.readFileSync(existing, 'utf8'), 'keep me');
        assert.equal(fs.existsSync(path.join(directory, 'flights_01.bbl')), false);

        answer = true;
        assert.equal(await app.context.writeSplitLogs(parts, target), true);
        assert.deepEqual([...fs.readFileSync(existing)], [3, 4]);
    } finally {
        fs.rmSync(directory, {recursive: true, force: true});
    }
});

test('cancelling the folder dialog produces no target', async () => {
    const app = setup();
    const pending = app.context.pickSplitFolder({});
    assert.equal(app.input.attributes.nwworkingdir, undefined);
    app.input.emit('cancel');
    assert.equal(await pending, null);
});

test('a browser opens its folder picker at the source file handle', async () => {
    let options;
    const handle = {kind: 'file'};
    const app = setup({
        require: undefined,
        window: {
            showDirectoryPicker: async (o) => {
                options = o;
                throw Object.assign(new Error('dismissed'), {name: 'AbortError'});
            },
        },
    });
    assert.equal(await app.context.pickSplitFolder({}, Promise.resolve(handle)), null);
    assert.equal(options.startIn, handle);
    assert.equal(options.mode, 'readwrite');
});
