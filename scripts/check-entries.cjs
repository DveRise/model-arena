const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const root = path.join(__dirname, '..');
const participants = path.join(root, 'participants');
const roster = JSON.parse(fs.readFileSync(path.join(participants, 'roster.json'), 'utf8'));
const workerPath = path.join(root, 'dist', 'worker.js');
const state = {
    version: 1, self: 0, tick: 0, time: 0, remaining: null, allowRespawn: false,
    bounds: { minX: -4000, minY: -4000, maxX: 4000, maxY: 4000 },
    cells: [{ id: 1, x: 0, y: 0, radius: Math.sqrt(1000), mass: 10, type: 'player', owner: 0 }],
    visible: [{ id: 2, x: 90, y: 40, radius: 8, mass: 0.64, type: 'food', owner: null }]
};

function request(worker, payload) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            worker.off('message', receive);
            reject(new Error('Worker did not respond'));
        }, 5000);
        function receive(result) {
            clearTimeout(timer);
            if (result.ok) resolve(result.action);
            else reject(new Error(result.error));
        }
        worker.once('message', receive);
        worker.postMessage(payload);
    });
}

async function check(name, file) {
    const worker = new Worker(
        'const { parentPort, workerData } = require("node:worker_threads");' +
        'globalThis.self = { postMessage: value => parentPort.postMessage(value) };' +
        'require(workerData); parentPort.on("message", data => self.onmessage({data}));',
        { eval: true, workerData: workerPath }
    );
    let workerError;
    worker.on('error', error => { workerError = error; });
    try {
        await request(worker, { init: fs.readFileSync(file, 'utf8') });
        const action = await request(worker, { state });
        assert.ok(Number.isFinite(action.x) && Number.isFinite(action.y));
        console.log('OK', name);
    } catch (error) {
        throw new Error(name + ': ' + (workerError ?? error).message);
    } finally {
        await worker.terminate();
    }
}

(async () => {
    for (const { name, strategy, avatar } of roster) {
        assert.ok(fs.statSync(path.join(participants, avatar)).size > 0);
        await check(name, path.join(participants, strategy));
    }
    const examples = path.join(root, 'examples');
    for (const name of fs.readdirSync(examples).filter(name => name.endsWith('.js'))) {
        await check(name, path.join(examples, name));
    }
})().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
