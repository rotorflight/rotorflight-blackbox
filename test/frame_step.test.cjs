const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function openLog(interval = 10) {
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
    const frames = Array.from({length: 80 / interval + 1}, (_, i) => [
        'I'.charCodeAt(0), i, i * interval, i === 0 ? 85 : 0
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
    const log = openLog(5);
    log.setFieldSmoothing({2: 40});

    // Visiting the end also caches the chunk starting at 40. Its first frame
    // should average all 17 samples, including the initial spike of 85.
    assert.equal(log.getSmoothedFrameAtTime(80)[1], 80);
    assert.equal(log.getSmoothedFrameAtTime(40)[2], 5);
});
