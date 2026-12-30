const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(firmwareVersion) {
    const context = vm.createContext({FIRMWARE_TYPE_BETAFLIGHT: 3, FIRMWARE_TYPE_ROTORFLIGHT: 5}); // from flightlog_parser.js
    for (const file of ['vendor/semver.js', 'flightlog_fielddefs.js', 'flightlog_fields_presenter.js'])
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'), context);
    vm.runInContext(`
        adjustFieldDefsList(FIRMWARE_TYPE_ROTORFLIGHT, '${firmwareVersion}');
        FlightLogFieldPresenter.adjustDebugDefsList(FIRMWARE_TYPE_ROTORFLIGHT, '${firmwareVersion}');`, context);
    return context;
}

function debugModes(firmwareVersion) {
    return Array.from(vm.runInContext('DEBUG_MODE', load(firmwareVersion)));
}

// The index is the firmware's debug mode number (debugType_e in src/main/build/debug.h)
test('debug modes of Rotorflight 4.6 and 4.7 are named', () => {
    const rf46 = debugModes('4.6.0');
    assert.equal(rf46.length, 82);
    assert.equal(rf46[80], 'POLAR_RATE');
    assert.equal(rf46[81], 'GYRO_CALIBRATION');

    const rf47 = debugModes('4.7.0');
    assert.equal(rf47.length, 84);
    assert.deepEqual(rf47.slice(0, 82), rf46);
    assert.equal(rf47[82], 'FBUS');
    assert.equal(rf47[83], 'PROFILE_BLEND');
});

test('the PROFILE_BLEND debug values have labels', () => {
    const {FlightLogFieldPresenter} = load('4.7.0');
    const label = (field) => FlightLogFieldPresenter.fieldNameToFriendly(field, 83);
    assert.equal(label('debug[all]'), 'Profile Blend');
    assert.equal(label('debug[0]'), 'Blend Progress [0-1000]');
    assert.equal(label('debug[3]'), 'HS Requested');
    assert.equal(label('debug[7]'), 'Roll P Gain');
});
