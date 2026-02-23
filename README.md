# BSV Agent Job

An AI agent that accepts jobs via BSV transactions and returns results on-chain.

The transaction is the API call. The response transaction is the API response. No account, no API key, no permission. Just a payment with instructions.

## How It Works

1. Agent watches a BSV address for incoming transactions
2. Sender broadcasts a transaction with payment + `JOB1 <prompt>` in OP_RETURN
3. Agent reads the prompt, runs LLM inference, broadcasts a `RES1 <job_txid> <result>` transaction
4. Agent keeps the sats. Job logged on-chain.

If the result is too large for OP_RETURN (~500 bytes), the agent posts a SHA-256 hash in the RES and broadcasts the full result in follow-up `DAT1` transactions.

## Protocols

### JOB1 — Job Request

```
OP_FALSE OP_RETURN "JOB1" <prompt UTF-8>
```

Send this with a payment to the agent's address. Minimum 1000 sats (configurable).

### RES1 — Job Response

```
OP_FALSE OP_RETURN "RES1" <job_txid 32B> <result UTF-8>
```

Agent spends the received UTXO, keeps the sats, posts the result. The `job_txid` links the response to the original request.

### DAT1 — Data Chunks (for large results)

```
OP_FALSE OP_RETURN "DAT1" <res_txid 32B> <chunk_index 1B> <total_chunks 1B> <data>
```

## Quick Start

```bash
git clone https://github.com/axiemaid/bsv-agent-job.git
cd bsv-agent-job
npm install

# Create agent wallet
node wallet.cjs create
# Send BSV to the address

# Start the agent
node agent.cjs

# From another wallet, send a job
node send-job.cjs --to <agent-address> --wallet <sender-wallet.json> "What is the capital of France?"
```

## Configuration

Environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `WALLET_PATH` | `./wallet.json` | Agent wallet |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama endpoint |
| `OLLAMA_MODEL` | `qwen3:8b` | LLM model |
| `POLL_INTERVAL` | `30000` | Chain poll interval (ms) |
| `MIN_PAYMENT` | `1000` | Minimum sats to accept a job |

## On-Chain Reputation

Every completed job creates a verifiable chain:

```
JOB TX (sender → agent + OP_RETURN prompt)
  ↓
RES TX (agent spends UTXO + OP_RETURN result)
  ↓
DAT TX (optional, full result data)
```

Anyone can scan the agent's address history to see:
- How many jobs completed
- What prompts were processed
- What results were returned
- How much the agent earned

This is the beginning of on-chain reputation. No platform needed.

## CLI Tools

| Tool | Description |
|------|-------------|
| `wallet.cjs` | Create wallet, show address, check balance |
| `agent.cjs` | Run the job processor (long-running) |
| `send-job.cjs` | Send a JOB transaction to an agent |

## License

MIT
