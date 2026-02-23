#!/usr/bin/env node
'use strict';

/**
 * Send a JOB transaction to a BSV agent.
 *
 * Usage: node send-job.cjs --to <agent-address> --wallet <wallet.json> "prompt text"
 *        node send-job.cjs --to <agent-address> --wallet <wallet.json> --sats 2000 "prompt text"
 *
 * Sends sats + OP_RETURN: JOB1 <prompt>
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const bsv = require('bsv');

const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
const JOB_PREFIX = 'JOB1';
const DEFAULT_SATS = 1000;

function httpGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { Accept: 'application/json' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode === 404) return resolve(null);
        try { resolve(JSON.parse(d)); }
        catch { reject(new Error(`Bad JSON: ${d.slice(0, 200)}`)); }
      });
    }).on('error', reject);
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

// Parse args
const args = {};
const positional = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--') && i + 1 < process.argv.length) {
    args[process.argv[i].replace(/^--/, '')] = process.argv[++i];
  } else {
    positional.push(process.argv[i]);
  }
}

const TO_ADDRESS = args.to;
const WALLET_PATH = args.wallet || path.join(__dirname, 'wallet.json');
const SATS = parseInt(args.sats || DEFAULT_SATS);
const PROMPT = positional.join(' ');

if (!TO_ADDRESS || !PROMPT) {
  console.log('Usage: node send-job.cjs --to <agent-address> --wallet <path> "prompt"');
  console.log('');
  console.log('Options:');
  console.log('  --to <address>     Agent BSV address');
  console.log('  --wallet <path>    Path to sender wallet.json');
  console.log('  --sats <amount>    Payment amount (default: 1000)');
  process.exit(1);
}

async function sendJob() {
  if (!fs.existsSync(WALLET_PATH)) {
    console.error(`Wallet not found: ${WALLET_PATH}`);
    process.exit(1);
  }

  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf-8'));
  const privateKey = bsv.PrivateKey.fromWIF(wallet.wif);
  const fromAddress = privateKey.toAddress();

  console.log(`📤 Sending JOB to ${TO_ADDRESS}`);
  console.log(`   Payment: ${SATS} sats`);
  console.log(`   Prompt:  "${PROMPT}"`);

  // Fetch UTXOs
  const utxos = await httpGet(`${WOC}/address/${fromAddress.toString()}/unspent`);
  if (!utxos || utxos.length === 0) {
    console.error(`❌ No UTXOs at ${fromAddress.toString()}`);
    process.exit(1);
  }

  const totalAvailable = utxos.reduce((s, u) => s + u.value, 0);
  if (totalAvailable < SATS + 500) {
    console.error(`❌ Need ${SATS + 500} sats, only ${totalAvailable} available`);
    process.exit(1);
  }

  // Build OP_RETURN
  const opReturn = bsv.Script.buildSafeDataOut([
    Buffer.from(JOB_PREFIX),
    Buffer.from(PROMPT, 'utf-8'),
  ]);

  const tx = new bsv.Transaction();

  for (const u of utxos) {
    tx.from({
      txId: u.tx_hash,
      outputIndex: u.tx_pos,
      script: bsv.Script.buildPublicKeyHashOut(fromAddress).toHex(),
      satoshis: u.value,
    });
  }

  // Output 0: payment to agent
  tx.to(TO_ADDRESS, SATS);

  // Output 1: OP_RETURN with job
  tx.addOutput(new bsv.Transaction.Output({ script: opReturn, satoshis: 0 }));

  // Change
  tx.change(fromAddress);
  tx.feePerKb(1000);
  tx.sign(privateKey);

  const txhex = tx.serialize();
  console.log(`   TX size: ${txhex.length / 2} bytes`);

  const txid = await wocBroadcast(txhex);

  console.log('');
  console.log('═══════════════════════════════════════════════');
  console.log(`   ✅ JOB sent!`);
  console.log(`   TXID: ${txid}`);
  console.log(`   https://whatsonchain.com/tx/${txid}`);
  console.log('═══════════════════════════════════════════════');
  console.log('');
  console.log('Watch for the RES transaction from the agent.');
}

sendJob().catch(err => {
  console.error('❌', err.message);
  process.exit(1);
});
