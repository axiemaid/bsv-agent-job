#!/usr/bin/env node
'use strict';

/**
 * BSV Agent Job Processor
 *
 * Watches a BSV address for incoming transactions with JOB OP_RETURN.
 * Does the work (LLM inference via Ollama), broadcasts a RES transaction.
 * The transaction is the API call. The response transaction is the API response.
 * No account, no API key, no permission. Just a payment with instructions.
 *
 * JOB format:  OP_FALSE OP_RETURN "JOB1" <prompt UTF-8>
 * RES format:  OP_FALSE OP_RETURN "RES1" <job_txid 32B> <result UTF-8>
 *
 * If result exceeds ~500 bytes, post hash in RES and store full result
 * in a follow-up DATA transaction.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const bsv = require('bsv');
const crypto = require('crypto');

// === Config ===
const WALLET_PATH = process.env.WALLET_PATH || path.join(__dirname, 'wallet.json');
const STATE_PATH = path.join(__dirname, 'state.json');
const LOG_PATH = path.join(__dirname, 'jobs.log');
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen3:8b';
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL || '30000'); // 30s
const MIN_PAYMENT = parseInt(process.env.MIN_PAYMENT || '1000'); // minimum sats to accept a job
const MAX_RESULT_OPRETURN = 500; // bytes before we hash+store instead
const WOC = 'https://api.whatsonchain.com/v1/bsv/main';

const JOB_PREFIX = 'JOB1';
const RES_PREFIX = 'RES1';

// === Helpers ===
function httpGet(url) {
  const mod = url.startsWith('https') ? https : http;
  return new Promise((resolve, reject) => {
    mod.get(url, { headers: { Accept: 'application/json' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode === 404) return resolve(null);
        try { resolve(JSON.parse(d)); }
        catch { reject(new Error(`Bad JSON (${res.statusCode}): ${d.slice(0, 200)}`)); }
      });
    }).on('error', reject);
  });
}

function httpPost(url, body) {
  const mod = url.startsWith('https') ? https : http;
  const data = JSON.stringify(body);
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode >= 400) reject(new Error(`HTTP ${res.statusCode}: ${d.slice(0, 300)}`));
        else {
          try { resolve(JSON.parse(d)); }
          catch { resolve(d); }
        }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function wocBroadcast(txhex) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ txhex });
    const req = https.request({
      hostname: 'api.whatsonchain.com',
      path: '/v1/bsv/main/tx/raw',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode !== 200) reject(new Error(`Broadcast failed (${res.statusCode}): ${d}`));
        else resolve(d.replace(/"/g, '').trim());
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_PATH, line + '\n');
}

// === State ===
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8')); }
  catch { return { processedJobs: [], lastSeen: null }; }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// === Decode JOB from transaction ===
function decodeJob(tx) {
  for (const vout of (tx.vout || [])) {
    const hex = vout.scriptPubKey?.hex;
    if (!hex) continue;

    // Look for OP_FALSE OP_RETURN pattern with JOB1 prefix
    // buildSafeDataOut: 006a + pushdata chunks
    const jobHex = Buffer.from(JOB_PREFIX).toString('hex'); // 4a4f4231
    const idx = hex.indexOf(jobHex);
    if (idx === -1) continue;

    // Everything after prefix push is the prompt
    // Format: 006a 04 4a4f4231 <pushdata len> <prompt bytes>
    const afterPrefix = hex.slice(idx + jobHex.length);
    if (afterPrefix.length < 2) continue;

    const pushLen = parseInt(afterPrefix.slice(0, 2), 16);
    if (pushLen === 0 || afterPrefix.length < 2 + pushLen * 2) continue;
    const promptHex = afterPrefix.slice(2, 2 + pushLen * 2);
    const prompt = Buffer.from(promptHex, 'hex').toString('utf-8');

    return { prompt };
  }
  return null;
}

// === Find payment to our address in a transaction ===
function findPayment(tx, address) {
  let total = 0;
  const utxos = [];
  for (let i = 0; i < (tx.vout || []).length; i++) {
    const out = tx.vout[i];
    const addrs = out.scriptPubKey?.addresses || [];
    if (addrs.includes(address)) {
      const sats = Math.round(out.value * 1e8);
      total += sats;
      utxos.push({ txid: tx.txid, vout: i, sats, script: out.scriptPubKey.hex });
    }
  }
  return { total, utxos };
}

// === LLM Inference ===
async function runLLM(prompt) {
  log(`  🧠 Running inference: "${prompt.slice(0, 80)}..."`);
  const resp = await httpPost(`${OLLAMA_URL}/api/generate`, {
    model: OLLAMA_MODEL,
    prompt,
    stream: false,
  });

  // qwen3 puts the answer in thinking tags sometimes
  let result = resp.response || '';
  // Extract from <think>...</think> if present, use content after it
  const thinkEnd = result.indexOf('</think>');
  if (thinkEnd !== -1) {
    result = result.slice(thinkEnd + 8).trim();
  }
  return result;
}

// === Build and broadcast RES transaction ===
async function sendResponse(privateKey, utxos, jobTxid, result) {
  const address = privateKey.toAddress();

  // Decide: inline result or hash it
  const resultBuf = Buffer.from(result, 'utf-8');
  let resultPayload;
  let hashed = false;

  if (resultBuf.length <= MAX_RESULT_OPRETURN) {
    resultPayload = resultBuf;
  } else {
    // Too large — post hash, store full result on-chain later
    resultPayload = Buffer.concat([
      Buffer.from('HASH:'),
      Buffer.from(crypto.createHash('sha256').update(resultBuf).digest('hex')),
    ]);
    hashed = true;
  }

  const jobTxidBuf = Buffer.from(jobTxid, 'hex');

  const opReturn = bsv.Script.buildSafeDataOut([
    Buffer.from(RES_PREFIX),
    jobTxidBuf,
    resultPayload,
  ]);

  const tx = new bsv.Transaction();

  for (const utxo of utxos) {
    tx.from({
      txId: utxo.txid,
      outputIndex: utxo.vout,
      script: utxo.script,
      satoshis: utxo.sats,
    });
  }

  // OP_RETURN output
  tx.addOutput(new bsv.Transaction.Output({ script: opReturn, satoshis: 0 }));

  // Change back to self (keeps the sats minus fee)
  tx.change(address);
  tx.feePerKb(1000);
  tx.sign(privateKey);

  const txhex = tx.serialize();
  const txid = await wocBroadcast(txhex);

  log(`  📡 RES broadcast: ${txid}`);
  log(`     https://whatsonchain.com/tx/${txid}`);

  // If hashed, broadcast full result as a follow-up DATA tx
  if (hashed) {
    await delay(1000);
    await sendData(privateKey, txid, resultBuf);
  }

  return txid;
}

// === Broadcast full result data if too large for single OP_RETURN ===
async function sendData(privateKey, resTxid, dataBuf) {
  const address = privateKey.toAddress();

  // Fetch UTXOs again (the RES tx created change)
  await delay(2000);
  const utxos = await httpGet(`${WOC}/address/${address.toString()}/unspent`);
  if (!utxos || utxos.length === 0) {
    log('  ⚠️ No UTXOs for DATA tx — full result not posted on-chain');
    // Save locally as fallback
    const fallbackPath = path.join(__dirname, `data-${resTxid.slice(0, 16)}.txt`);
    fs.writeFileSync(fallbackPath, dataBuf);
    log(`  💾 Saved locally: ${fallbackPath}`);
    return;
  }

  // Chunk if needed (OP_RETURN ~100KB safe limit, but keep it reasonable)
  const MAX_CHUNK = 4000;
  const chunks = [];
  for (let i = 0; i < dataBuf.length; i += MAX_CHUNK) {
    chunks.push(dataBuf.slice(i, i + MAX_CHUNK));
  }

  for (let i = 0; i < chunks.length; i++) {
    const opReturn = bsv.Script.buildSafeDataOut([
      Buffer.from('DAT1'),
      Buffer.from(resTxid, 'hex'),
      Buffer.from([i]),          // chunk index
      Buffer.from([chunks.length]), // total chunks
      chunks[i],
    ]);

    const freshUtxos = await httpGet(`${WOC}/address/${address.toString()}/unspent`);
    if (!freshUtxos || freshUtxos.length === 0) break;

    const tx = new bsv.Transaction();
    for (const u of freshUtxos) {
      tx.from({
        txId: u.tx_hash,
        outputIndex: u.tx_pos,
        script: bsv.Script.buildPublicKeyHashOut(address).toHex(),
        satoshis: u.value,
      });
    }
    tx.addOutput(new bsv.Transaction.Output({ script: opReturn, satoshis: 0 }));
    tx.change(address);
    tx.feePerKb(1000);
    tx.sign(privateKey);

    const txid = await wocBroadcast(tx.serialize());
    log(`  📦 DATA chunk ${i + 1}/${chunks.length}: ${txid}`);
    await delay(1000);
  }
}

// === Main loop ===
async function main() {
  if (!fs.existsSync(WALLET_PATH)) {
    console.error('No wallet found. Run: node wallet.cjs create');
    process.exit(1);
  }

  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf-8'));
  const privateKey = bsv.PrivateKey.fromWIF(wallet.wif);
  const address = wallet.address;

  log('═══════════════════════════════════════════════');
  log('🤖 BSV Agent Job Processor');
  log(`   Address: ${address}`);
  log(`   Model:   ${OLLAMA_MODEL}`);
  log(`   Min payment: ${MIN_PAYMENT} sats`);
  log(`   Poll interval: ${POLL_INTERVAL / 1000}s`);
  log('   Send a JOB transaction to start.');
  log('═══════════════════════════════════════════════');

  const state = loadState();

  while (true) {
    try {
      // Fetch transaction history for our address
      const history = await httpGet(`${WOC}/address/${address}/history`);
      if (!history || history.length === 0) {
        await delay(POLL_INTERVAL);
        continue;
      }

      for (const entry of history) {
        const txid = entry.tx_hash;

        // Skip already processed
        if (state.processedJobs.includes(txid)) continue;

        // Fetch full tx
        await delay(300);
        const tx = await httpGet(`${WOC}/tx/${txid}`);
        if (!tx) continue;

        // Check for JOB OP_RETURN
        const job = decodeJob(tx);
        if (!job) {
          state.processedJobs.push(txid);
          saveState(state);
          continue;
        }

        // Check payment
        const payment = findPayment(tx, address);
        if (payment.total < MIN_PAYMENT) {
          log(`⚠️ Job ${txid.slice(0, 16)}... underpaid (${payment.total} < ${MIN_PAYMENT} sats) — skipping`);
          state.processedJobs.push(txid);
          saveState(state);
          continue;
        }

        log('');
        log(`📥 JOB received: ${txid}`);
        log(`   Payment: ${payment.total} sats`);
        log(`   Prompt:  "${job.prompt}"`);

        // Do the work
        const result = await runLLM(job.prompt);
        log(`   Result:  "${result.slice(0, 100)}..."`);

        // Broadcast response
        const resTxid = await sendResponse(privateKey, payment.utxos, txid, result);

        // Log job
        const jobLog = {
          jobTxid: txid,
          resTxid,
          prompt: job.prompt,
          result,
          sats: payment.total,
          timestamp: new Date().toISOString(),
        };
        fs.appendFileSync(
          path.join(__dirname, 'jobs.jsonl'),
          JSON.stringify(jobLog) + '\n'
        );

        state.processedJobs.push(txid);
        saveState(state);

        log(`✅ Job complete. Earned ${payment.total} sats.`);
      }
    } catch (err) {
      log(`❌ Error: ${err.message}`);
    }

    await delay(POLL_INTERVAL);
  }
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
