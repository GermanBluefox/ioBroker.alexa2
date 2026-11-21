'use strict';

/**
 * The standard commands of the shared catalog of ioBroker adapters (HELP.md of ioBroker.assistant):
 * speak (speech.speak) and getPlayers (media.getPlayers). They take the Alexa connection and the adapter as `ctx`,
 * so they can be tested with fakes.
 */

/** Alexa speaks at most 250 characters in one speak command */
const MAX_SPEAK_LENGTH = 250;

/**
 * The text of an ioBroker name, which may be an object with translations
 *
 * @param {string | Record<string, string> | undefined} name the name
 * @param {string} language the language to take from a translation object
 * @returns {string} the text
 */
function nameText(name, language) {
    if (!name || typeof name !== 'object') return name ? String(name) : '';
    return name[language] || name.en || Object.values(name)[0] || '';
}

/**
 * Find the item a user means: an id or a name, without case; an exact hit wins over a part of a name.
 *
 * @param {{id: string, name: string, names?: string[]}[]} items the items with their names
 * @param {string} wanted the id or name given by the caller
 * @param {string} what "device" or "room", for the error text
 * @returns {{item: object} | {error: string, reason: string, candidates: string[]}} the hit or the error answer
 */
function findByName(items, wanted, what) {
    const text = String(wanted).trim().toLowerCase();
    const namesOf = item => (item.names || [item.name]).map(name => String(name).toLowerCase());
    let hits = items.filter(item => item.id.toLowerCase() === text || namesOf(item).includes(text));
    if (!hits.length) hits = items.filter(item => namesOf(item).some(name => name.includes(text)));
    if (hits.length === 1) return {item: hits[0]};
    const candidates = (hits.length ? hits : items).map(item => item.name);
    if (hits.length) {
        return {error: `"${wanted}" fits several ${what}s: ${candidates.join(', ')}`, reason: 'AMBIGUOUS', candidates};
    }
    return {error: `Unknown ${what} "${wanted}"`, reason: 'NOT_FOUND', candidates};
}

/**
 * Split a text into the parts Alexa speaks one after another: ";" separates blocks (as in Commands.speak), and a
 * block longer than 250 characters is cut after a sentence, a comma or a word.
 *
 * @param {string} text the text
 * @param {number} [max] the most characters of one part
 * @returns {string[]} the parts
 */
function splitSpeakText(text, max = MAX_SPEAK_LENGTH) {
    const parts = [];
    for (const block of String(text).split(';')) {
        let rest = block.replace(/\s+/g, ' ').trim();
        while (rest.length > max) {
            const sentence = Math.max(...['. ', '! ', '? '].map(end => rest.lastIndexOf(end, max - 1)));
            const comma = rest.lastIndexOf(', ', max - 1);
            const space = rest.lastIndexOf(' ', max);
            const cut = sentence > max / 2 ? sentence + 1 : comma > max / 2 ? comma + 1 : space > 0 ? space : max;
            parts.push(rest.substring(0, cut).trim());
            rest = rest.substring(cut).trim();
        }
        if (rest) parts.push(rest);
    }
    return parts;
}

/**
 * The Alexa sequence that speaks the parts on the devices, as the state Commands.speak builds it: first the speak
 * volume, then the texts, then the volume of before.
 *
 * @param {{serial: string, volume?: number, currentVolume?: number}[]} targets the devices with the wanted volume
 *   and the volume they have now (Player.volume)
 * @param {string[]} parts the texts
 * @returns {object[]} the nodes for sendMultiSequenceCommand
 */
function buildSpeakSequence(targets, parts) {
    const volumes = [];
    const speaks = [];
    const resets = [];
    for (const {serial, volume, currentVolume} of targets) {
        if (volume > 0 && volume !== currentVolume) {
            volumes.push({command: 'volume', value: volume, device: serial});
            if (currentVolume > 0) resets.push({command: 'volume', value: currentVolume, device: serial});
        }
        speaks.push({sequenceType: 'SerialNode', nodes: parts.map(value => ({command: 'speak', value, device: serial}))});
    }
    const nodes = [];
    if (volumes.length) nodes.push({sequenceType: 'ParallelNode', nodes: volumes});
    nodes.push({sequenceType: 'ParallelNode', nodes: speaks});
    if (resets.length) nodes.push({sequenceType: 'ParallelNode', nodes: resets});
    return nodes;
}

/**
 * The Echo devices that speak (they have the states Commands.*) or play (Player.*), with their rooms
 *
 * @param {{alexa: object, adapter: object}} ctx the Alexa connection and the adapter
 * @param {boolean} players true: the devices with a player, false: the devices that speak
 * @returns {Promise<{devices: object[], rooms: object[]}>} devices {id, name, device, room?} and rooms {id, name,
 *   names, serials}
 */
async function getEchoDevices(ctx, players) {
    const config = await ctx.adapter.getForeignObjectAsync('system.config');
    const language = (config && config.common && config.common.language) || 'en';
    const enums = (await ctx.adapter.getForeignObjectsAsync('enum.rooms.*', 'enum')) || {};
    const prefix = `${ctx.adapter.namespace}.Echo-Devices.`;
    const rooms = Object.keys(enums).map(id => {
        const common = (enums[id] && enums[id].common) || {};
        const names = common.name && typeof common.name === 'object' ? Object.values(common.name) : [common.name || ''];
        return {
            id,
            name: nameText(common.name, language) || id.split('.').pop(),
            names: [...names, id.split('.').pop()],
            serials: (common.members || []).filter(m => m.startsWith(prefix)).map(m => m.substring(prefix.length).split('.')[0]),
        };
    });
    const devices = Object.values(ctx.alexa.serialNumbers || {})
        .filter(device => (players ? device.isControllable : device.deviceTypeDetails && device.deviceTypeDetails.commandSupport))
        .map(device => {
            const room = rooms.find(r => r.serials.includes(device.serialNumber));
            return {id: device.serialNumber, name: device._name || device.serialNumber, device, room: room && room.name};
        });
    return {devices, rooms};
}

/**
 * speech.speak {text, device?, room?, volume?}: Alexa says the text on the device, on the Echo devices of the room
 * or on all Echo devices. Answers when Amazon took the sequence.
 *
 * @param {{alexa: object, adapter: object}} ctx the Alexa connection and the adapter
 * @param {object | string} message the parameters (a text alone is the text)
 * @returns {Promise<object>} {ok: true, devices: [names]} or {error, reason?, candidates?}
 */
async function speak(ctx, message) {
    message = message && typeof message === 'object' ? message : {text: message};
    const parts = splitSpeakText(typeof message.text === 'string' || typeof message.text === 'number' ? message.text : '');
    if (!parts.length) return {error: 'No text given', reason: 'BAD_REQUEST'};
    let volume;
    if (message.volume !== undefined && message.volume !== null && message.volume !== '') {
        volume = Math.round(Number(message.volume));
        if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
            return {error: `The volume "${message.volume}" is not a number from 0 to 100`, reason: 'BAD_REQUEST'};
        }
    }
    if (!ctx.alexa) return {error: 'Alexa connection not initialized', reason: 'NOT_CONNECTED'};

    const {devices, rooms} = await getEchoDevices(ctx, false);
    // Without device and room: all devices; a group speaks on its members, so the groups are left out
    let targets = devices.filter(d => !d.device.isMultiroomDevice);
    if (message.device) {
        const found = findByName(devices, message.device, 'device');
        if (found.error) return found;
        targets = [found.item];
    } else if (message.room) {
        const found = findByName(rooms, message.room, 'room');
        if (found.error) return found;
        targets = targets.filter(d => found.item.serials.includes(d.id));
        if (!targets.length) {
            return {error: `No Echo device in the room "${found.item.name}"`, reason: 'NOT_FOUND', candidates: devices.map(d => d.name)};
        }
    }
    if (!targets.length) return {error: 'No Echo device that can speak', reason: 'NOT_FOUND'};

    const members = [];
    for (const {device} of targets) {
        const list = device.isMultiroomDevice && device.clusterMembers ? device.clusterMembers.map(serial => ctx.alexa.find(serial)) : [device];
        list.forEach(member => member && !members.includes(member) && members.push(member));
    }
    const speakTargets = [];
    for (const member of members) {
        const state = await ctx.adapter.getStateAsync(`Echo-Devices.${member.serialNumber}.Player.volume`);
        speakTargets.push({
            serial: member.serialNumber,
            volume: volume !== undefined ? volume : member.speakVolume,
            currentVolume: state && typeof state.val === 'number' ? state.val : 0,
        });
    }
    if (!speakTargets.length) return {error: 'The group has no Echo device', reason: 'NOT_FOUND'};

    return new Promise(resolve => {
        ctx.alexa.sendMultiSequenceCommand(speakTargets[0].serial, buildSpeakSequence(speakTargets, parts), null, ctx.alexa.ownerCustomerId, err => {
            if (err) {
                resolve({error: `Alexa did not take the text: ${(err && err.message) || err}`});
            } else {
                resolve({ok: true, devices: targets.map(d => d.name)});
            }
        });
    });
}

/**
 * media.getPlayers {}: the Echo devices and groups with a media player
 *
 * @param {{alexa: object, adapter: object}} ctx the Alexa connection and the adapter
 * @returns {Promise<object>} {players: [{id, name, room?, kinds, group?}]} or {error, reason}
 */
async function getPlayers(ctx) {
    if (!ctx.alexa) return {error: 'Alexa connection not initialized', reason: 'NOT_CONNECTED'};
    const {devices} = await getEchoDevices(ctx, true);
    return {
        players: devices.map(d => ({
            id: d.id,
            name: d.name,
            room: d.room,
            kinds: d.device.deviceFamily === 'FIRE_TV' ? ['audio', 'video'] : ['audio'],
            group: d.device.isMultiroomDevice ? true : undefined,
        })),
    };
}

module.exports = {MAX_SPEAK_LENGTH, findByName, splitSpeakText, buildSpeakSequence, getEchoDevices, speak, getPlayers};
