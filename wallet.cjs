#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const bsv = require('bsv');

const WALLET_PATH = process.env.WALLET_PATH || path.join(__dirname, 'wallet.json');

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

const cmd = process.argv[2];

if (cmd === 'create') {
  if (fs.existsSync(WALLET_PATH)) {
    console.error(`Wallet already exists: ${WALLET_PATH}`);
    process.exit(1);
  }
  const key = bsv.PrivateKey.fromRandom('mainnet');
  const wallet = {
    wif: key.toWIF(),
    address: key.toAddress().toString(),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(WALLET_PATH, JSON.stringify(wallet, null, 2));
  console.log(`✅ Wallet created: ${WALLET_PATH}`);
  console.log(`   Address: ${wallet.address}`);
  console.log('\nSend BSV to this address. Incoming JOB transactions will be processed.');

} else if (cmd === 'address') {
  if (!fs.existsSync(WALLET_PATH)) {
    console.error('No wallet found. Run: node wallet.cjs create');
    process.exit(1);
  }
  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf-8'));
  console.log(wallet.address);

} else if (cmd === 'balance') {
  if (!fs.existsSync(WALLET_PATH)) {
    console.error('No wallet found. Run: node wallet.cjs create');
    process.exit(1);
  }
  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf-8'));
  httpGet(`https://api.whatsonchain.com/v1/bsv/main/address/${wallet.address}/balance`).then(bal => {
    const confirmed = bal.confirmed || 0;
    const unconfirmed = bal.unconfirmed || 0;
    console.log(`Address:     ${wallet.address}`);
    console.log(`Confirmed:   ${confirmed} sats`);
    console.log(`Unconfirmed: ${unconfirmed} sats`);
    console.log(`Total:       ${confirmed + unconfirmed} sats`);
  });

} else {
  console.log('Usage: node wallet.cjs <create|address|balance>');
}
