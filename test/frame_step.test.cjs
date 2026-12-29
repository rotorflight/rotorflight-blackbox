const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function openLog(times = Array.from({length: 9}, (_, i) => i * 10), spikeIndex = 0) {
    const $ = () => ({show() {}, hide() {}, addClass() {}, removeClass() {}});
    $.extend = Object.assign;
    const context = vm.createContext({console, $});
    for (const script of ['vendor/semver', 'tools', 'cache', 'datastream', 'decoders', 'imu',
        'flightlog_fielddefs', 'flightlog_fields_presenter', 'flightlog_parser', 'flightlog_index', 'flightlog']) {
        const file = path.join(__dirname, '../js', script + '.js');
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, {filename: file});
    }

    // A new chunk starts every four I-frames. All fields fit in one byte.
    const header = [
        'H Product:Blackbox flight data recorder by Nicholas Sherlock',
        'H Data version:2',
        'H Firmware type:Rotorflight',
        'H Firmware revision:Rotorflight 4.6.0 (a123456) STM32F7X2',
        'H I interval:1',
        'H P interval:1/1',
        'H Field I name:loopIteration,time,gyroADC[0]',
        'H Field I predictor:0,0,0',
        'H Field I encoding:1,1,1',
        'H Field P predictor:6,2,1',
        'H Field P encoding:9,0,0',
        ''
    ].join('\n');
    const frames = times.map((time, i) => [
        'I'.charCodeAt(0), i, time, i === spikeIndex ? 85 : 0
    ]);
    const log = new context.FlightLog(Buffer.concat([Buffer.from(header), Buffer.from(frames.flat())]));
    assert.equal(log.openLog(0), true);
    return log;
}

test('frame stepping crosses chunk boundaries in both directions', () => {
    const log = openLog();
    function times(time) {
        const {previous, current, next} = log.getCurrentFrameAtTime(time);
        return [previous?.[1], current?.[1], next?.[1]];
    }

    for (const smoothing of [{}, {2: 15}]) {
        log.setFieldSmoothing(smoothing);
        assert.deepEqual(times(30), [20, 30, 40]);
        assert.deepEqual(times(40), [30, 40, 50]);
        assert.equal(log.getSmoothedFrameAtTime(40)[1], 40);
        assert.deepEqual(times(45), [30, 40, 50]);
        assert.deepEqual(times(0), [undefined, 0, 10]);
        assert.deepEqual(times(80), [70, 80, undefined]);
        assert.equal(log.getSmoothedFrameAtTime(80)[1], 80);
    }
});

test('stepping back reuses a fully smoothed frame even when the window spans several chunks', () => {
    const log = openLog(Array.from({length: 17}, (_, i) => i * 5));
    log.setFieldSmoothing({2: 40});

    // Visiting the end also caches the chunk starting at 40. Its first frame
    // should average all 17 samples, including the initial spike of 85.
    assert.equal(log.getSmoothedFrameAtTime(80)[1], 80);
    assert.equal(log.getSmoothedFrameAtTime(40)[2], 5);
});

test('repeated chunk timestamps at the start of the log include every sample', () => {
    // The first four chunks all start at 10.
    const log = openLog([...Array(16).fill(10), 50]);
    assert.equal(log.getSmoothedChunksInTimeRange(0, 0)[0].frames[0][1], 10);
    log.setFieldSmoothing({2: 0});
    const {previous, current, next} = log.getCurrentFrameAtTime(10);
    assert.deepEqual([previous, current[0], next[0]], [null, 15, 16]);
    assert.equal(log.getFrameAtTime(10)[0], 15);
    assert.equal(log.getSmoothedFrameAtTime(10)[0], 15);
    assert.equal(current[2], Math.round(85 / 16));
});

test('a smoothing boundary includes equal-time samples in the previous chunk', () => {
    const log = openLog([0, 1, 2, 10, 10, 11, 12, 13, 20, 21, 22, 23, 30], 3);
    log.setFieldSmoothing({2: 10});
    // Cache the chunk at 20 from the right, then visit it from the left.
    log.getSmoothedFrameAtTime(30);
    assert.equal(log.getSmoothedFrameAtTime(20)[2], Math.round(85 / 10));
});

test('zero-radius smoothing includes every chunk tied at the right edge', () => {
    const log = openLog([0, 1, 2, ...Array(16).fill(10)], 18);
    log.setFieldSmoothing({2: 0});
    const firstChunk = log.getSmoothedChunksInTimeRange(0, 0)[0];
    assert.equal(firstChunk.frames[3][2], Math.round(85 / 16));
});

test('raw ranges keep tied samples without adding an unrelated chunk', () => {
    const log = openLog([0, 1, 2, ...Array(13).fill(10), 50]);
    const indices = (from, to) => Array.from(log.getChunksInTimeRange(from, to), c => c.index);
    assert.deepEqual(indices(10, 10), [0, 1, 2, 3]);
    assert.deepEqual(indices(50, 50), [4]);
    assert.equal(log.getFrameAtTime(10)[0], 15);

    const tied = openLog([...Array(16).fill(10), 50]);
    const all = tied.getChunksInTimeRange(tied.getMinTime(), tied.getMaxTime());
    assert.equal(all.reduce((count, chunk) => count + chunk.frames.length, 0), 17);
});

test('stepping back skips frames with the same cursor time', () => {
    const log = openLog([0, 5, ...Array(16).fill(10), 20]);
    for (const smoothing of [{}, {2: 5}]) {
        log.setFieldSmoothing(smoothing);
        const seen = [20];
        for (let i = 0; i < 5; i++) {
            const {previous} = log.getCurrentFrameAtTime(seen[seen.length - 1]);
            if (!previous)
                break;
            seen.push(previous[1]);
        }
        assert.deepEqual(seen, [20, 10, 5, 0]);
    }
});
