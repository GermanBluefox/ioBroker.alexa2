'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { COMMANDS, HELP } = require('../lib/help.js');
const standard = require('../lib/standard.js');

/** The commands of processMessage in main.js */
function commandsOfMain() {
    const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
    const start = source.indexOf('function processMessage(');
    const end = source.indexOf('function answerStandard(');
    assert.ok(start > 0 && end > start, 'processMessage found');
    return [...source.slice(start, end).matchAll(/case '([^']+)'/g)].map(m => m[1]);
}

/** A fake Alexa connection with an Echo in the kitchen, one in the living room and a group of both */
function fakeContext(options = {}) {
    const sent = [];
    const kitchen = {serialNumber: 'K1', _name: 'Echo Kitchen', deviceTypeDetails: {commandSupport: true}, isControllable: true, speakVolume: 30};
    const living = {serialNumber: 'L1', _name: 'Echo Living Room', deviceTypeDetails: {commandSupport: true}, isControllable: true, deviceFamily: 'FIRE_TV'};
    const group = {serialNumber: 'G1', _name: 'Everywhere', deviceTypeDetails: {commandSupport: true}, isControllable: true, isMultiroomDevice: true, clusterMembers: ['K1', 'L1']};
    const app = {serialNumber: 'A1', _name: 'This Phone', deviceTypeDetails: {commandSupport: false}};
    const serialNumbers = {K1: kitchen, L1: living, G1: group, A1: app};
    const alexa = {
        serialNumbers,
        ownerCustomerId: 'C1',
        find: serial => serialNumbers[serial],
        sendMultiSequenceCommand: (serial, nodes, type, customer, callback) => {
            sent.push({serial, nodes, type, customer});
            setImmediate(() => callback(options.error ? new Error(options.error) : null, {}));
        },
    };
    const adapter = {
        namespace: 'alexa2.0',
        getForeignObjectAsync: async () => ({common: {language: 'de'}}),
        getForeignObjectsAsync: async () => ({
            'enum.rooms.kitchen': {common: {name: {en: 'Kitchen', de: 'Küche'}, members: ['alexa2.0.Echo-Devices.K1']}},
            'enum.rooms.living': {common: {name: 'Wohnzimmer', members: ['alexa2.0.Echo-Devices.L1.Player.volume', 'hm-rpc.0.ABC']}},
            'enum.rooms.bath': {common: {name: 'Bad', members: []}},
        }),
        getStateAsync: async id => (id === 'Echo-Devices.K1.Player.volume' ? {val: 50} : null),
    };
    return {ctx: {alexa, adapter}, sent};
}

describe('help', () => {
    it('lists exactly the commands processMessage answers', () => {
        assert.deepStrictEqual(COMMANDS.map(c => c.command).sort(), commandsOfMain().sort());
    });

    it('marks the standard commands of the shared catalog', () => {
        const marked = Object.fromEntries(COMMANDS.filter(c => c.standard).map(c => [c.command, c.standard]));
        assert.deepStrictEqual(marked, {speak: 'speech.speak', getPlayers: 'media.getPlayers'});
        assert.strictEqual(COMMANDS.find(c => c.command === 'speak').write, true);
        assert.strictEqual(COMMANDS.find(c => c.command === 'getPlayers').write, false);
        assert.ok(HELP.includes('speech.speak') && HELP.includes('media.getPlayers'));
    });

    it('names every command and keeps the lines short', () => {
        for (const { command } of COMMANDS.filter(c => c.command !== 'help')) {
            assert.ok(HELP.includes(`- ${command}`), command);
        }
        for (const line of HELP.split('\n')) {
            assert.ok(line.length <= 120, line);
        }
    });
});

describe('standard commands', () => {
    it('cuts long texts into parts Alexa can speak', () => {
        const sentence = 'This is a sentence with some words in it. ';
        const parts = standard.splitSpeakText(sentence.repeat(10));
        assert.ok(parts.length > 1);
        for (const part of parts) {
            assert.ok(part.length <= 250 && part.endsWith('.'), part);
        }
        assert.strictEqual(parts.join(' '), sentence.repeat(10).trim());
        assert.deepStrictEqual(standard.splitSpeakText(' one ; two;'), ['one', 'two']);
        assert.ok(standard.splitSpeakText('x'.repeat(600)).every(part => part.length <= 250));
    });

    it('finds devices by id or name, exact before partial', () => {
        const items = [{id: 'K1', name: 'Echo Kitchen'}, {id: 'K2', name: 'Echo Kitchen 2'}, {id: 'L1', name: 'Living'}];
        assert.strictEqual(standard.findByName(items, 'echo kitchen', 'device').item.id, 'K1');
        assert.strictEqual(standard.findByName(items, 'k2', 'device').item.id, 'K2');
        assert.strictEqual(standard.findByName(items, 'liv', 'device').item.id, 'L1');
        const ambiguous = standard.findByName(items, 'kitchen', 'device');
        assert.strictEqual(ambiguous.reason, 'AMBIGUOUS');
        assert.deepStrictEqual(ambiguous.candidates, ['Echo Kitchen', 'Echo Kitchen 2']);
        const unknown = standard.findByName(items, 'garage', 'device');
        assert.strictEqual(unknown.reason, 'NOT_FOUND');
        assert.strictEqual(unknown.candidates.length, 3);
    });

    it('speak: device by name, with the volume set and restored', async () => {
        const { ctx, sent } = fakeContext();
        const answer = await standard.speak(ctx, {text: 'Hello', device: 'echo kitchen', volume: '70', language: 'en'});
        assert.deepStrictEqual(answer, {ok: true, devices: ['Echo Kitchen']});
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0].nodes, [
            {sequenceType: 'ParallelNode', nodes: [{command: 'volume', value: 70, device: 'K1'}]},
            {sequenceType: 'ParallelNode', nodes: [{sequenceType: 'SerialNode', nodes: [{command: 'speak', value: 'Hello', device: 'K1'}]}]},
            {sequenceType: 'ParallelNode', nodes: [{command: 'volume', value: 50, device: 'K1'}]},
        ]);
        assert.strictEqual(sent[0].customer, 'C1');
    });

    it('speak: room, group, all devices', async () => {
        let { ctx, sent } = fakeContext();
        assert.deepStrictEqual(await standard.speak(ctx, {text: 'Hi', room: 'küche'}), {ok: true, devices: ['Echo Kitchen']});
        // the speak volume of the device (Commands.speak-volume) differs from the player volume
        assert.deepStrictEqual(sent[0].nodes[0], {sequenceType: 'ParallelNode', nodes: [{command: 'volume', value: 30, device: 'K1'}]});
        assert.deepStrictEqual(await standard.speak(ctx, {text: 'Hi', room: 'enum.rooms.living'}), {ok: true, devices: ['Echo Living Room']});
        assert.deepStrictEqual(sent[1].nodes, [{sequenceType: 'ParallelNode', nodes: [{sequenceType: 'SerialNode', nodes: [{command: 'speak', value: 'Hi', device: 'L1'}]}]}]);

        ({ ctx, sent } = fakeContext());
        assert.deepStrictEqual(await standard.speak(ctx, {text: 'Hi', device: 'everywhere'}), {ok: true, devices: ['Everywhere']});
        assert.deepStrictEqual(sent[0].nodes[1].nodes.map(n => n.nodes[0].device), ['K1', 'L1']);
        assert.deepStrictEqual(await standard.speak(ctx, 'Hi all'), {ok: true, devices: ['Echo Kitchen', 'Echo Living Room']});
        assert.deepStrictEqual(sent[1].nodes[1].nodes.map(n => n.nodes[0].device), ['K1', 'L1']);
    });

    it('speak: errors as {error, reason}', async () => {
        const { ctx, sent } = fakeContext();
        assert.strictEqual((await standard.speak(ctx, {text: ' '})).reason, 'BAD_REQUEST');
        assert.strictEqual((await standard.speak(ctx, {text: 'Hi', volume: 'loud'})).reason, 'BAD_REQUEST');
        const unknown = await standard.speak(ctx, {text: 'Hi', device: 'This Phone'});
        assert.strictEqual(unknown.reason, 'NOT_FOUND');
        assert.deepStrictEqual(unknown.candidates, ['Echo Kitchen', 'Echo Living Room', 'Everywhere']);
        assert.strictEqual((await standard.speak(ctx, {text: 'Hi', room: 'Bad'})).reason, 'NOT_FOUND');
        assert.strictEqual((await standard.speak(ctx, {text: 'Hi', room: 'Garage'})).reason, 'NOT_FOUND');
        assert.strictEqual((await standard.speak(ctx, {text: 'Hi', device: 'echo'})).reason, 'AMBIGUOUS');
        assert.strictEqual(sent.length, 0);
        assert.deepStrictEqual(await standard.speak({alexa: undefined, adapter: ctx.adapter}, {text: 'Hi'}), {error: 'Alexa connection not initialized', reason: 'NOT_CONNECTED'});
        const failing = fakeContext({error: 'Unknown Device or Serial number'});
        assert.deepStrictEqual(await standard.speak(failing.ctx, {text: 'Hi', device: 'K1'}), {error: 'Alexa did not take the text: Unknown Device or Serial number'});
    });

    it('getPlayers: the devices with a player', async () => {
        const { ctx } = fakeContext();
        const answer = JSON.parse(JSON.stringify(await standard.getPlayers(ctx)));
        assert.deepStrictEqual(answer, {
            players: [
                {id: 'K1', name: 'Echo Kitchen', room: 'Küche', kinds: ['audio']},
                {id: 'L1', name: 'Echo Living Room', room: 'Wohnzimmer', kinds: ['audio', 'video']},
                {id: 'G1', name: 'Everywhere', kinds: ['audio'], group: true},
            ],
        });
    });
});
