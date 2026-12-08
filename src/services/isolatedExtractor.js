const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

let active = 0;
const MAX_ACTIVE = 4;

function extractIsolated(payload) {
  if (active >= MAX_ACTIVE) return Promise.reject(Object.assign(new Error('Extraction busy'), { status: 503 }));
  active++;
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(__filename, {
      workerData: payload,
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 }
    }); } catch (error) { active--; reject(error); return; }
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {}).finally(() => { active--; });
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('Extraction timeout'), { status: 503 })), payload.llmConfig ? 10000 : 3000);
    worker.once('message', result => finish(null, result));
    worker.once('error', () => finish(Object.assign(new Error('Extraction failed'), { status: 503 })));
    worker.once('exit', () => finish(Object.assign(new Error('Extraction stopped'), { status: 503 })));
  });
}

if (!isMainThread) {
  const { extractCode, extractFromMime } = require('./codeExtractor');
  const { OpenClawLLMClient } = require('./openclawLLM');
  const options = { llmClient: workerData.llmConfig ? new OpenClawLLMClient(workerData.llmConfig) : null };
  const run = workerData.rawMime ? extractFromMime(workerData.rawMime, options) : extractCode(workerData.email, options);
  run.then(result => {
    // Raw message fragments never leave the worker or enter persistence/logs.
    const { raw, error, ...safe } = result;
    parentPort.postMessage(safe);
  });
}

module.exports = { extractIsolated };
