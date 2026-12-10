# Night Watch — Real-Time Fraud Detection Engine

Real-time, stateful transaction fraud detection and rule-compilation API built for **RUET CSE Fest 2027 Hackathon**.

- **Live Base URL:** `https://ruet-hackathon-2k27.onrender.com`
- **Repository:** `Shakil-Ahmmed-Dev/ruet-hackathon-2k27` (branch: `safin-fastapi`)

---

## Tech Stack

- **Backend:** Python 3, FastAPI, Uvicorn
- **HTTP Client:** `httpx` (synchronous `Client` offloaded via `asyncio.to_thread` with `trust_env=False` for non-blocking concurrency and TLS reliability)
- **Rule Compilation (LLM):** Google Gemini API (`gemini-3.5-flash-lite` with `thinkingLevel: MINIMAL` for ~0.8s latency) with automatic 4-model fallback chain (`gemini-3.5-flash-lite` → `gemini-3.5-flash` → `gemini-2.5-flash` → `gemini-3.1-flash-lite`, plus optional OpenRouter fallback)
- **Testing:** `pytest`, `pytest-asyncio`, and custom end-to-end live verification (`verify_live.py`)
- **Deployment:** Render

---

## Architecture & Request Pipeline

Every incoming event at `POST /decide` flows through a strict deterministic pipeline:

1. **Validator (`validator.py`):** Validates JSON structure, required fields, session existence, and allowed event types (`SESSION_START`, `SESSION_END`, `RULES_UPDATE`, `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`, `LOGIN`, `SIM_SWAP`, `DEVICE_CHANGE`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `SALARY_CREDIT`, `REMITTANCE_IN`, `ANALYST_VERDICT`). Returns `400` on malformed or invalid payloads.
2. **Sequencer (`sequencer.py`):**
   - Guarantees strict in-order execution per `session_id` using sequence buffering and `gap_timeout_ms`.
   - Enforces idempotency (replaying an identical `(session_id, seq)` returns the cached response; a modified payload returns `409 PAYLOAD_MISMATCH`).
   - Rejects late events arriving after a gap timeout with `409 STALE_SEQ`.
3. **Rule Compiler (`compiler.py`):**
   - Compiles natural-language English/Bangla fraud rules into a validated JSON AST in a single batched LLM call on `SESSION_START` and `RULES_UPDATE`.
   - Caches compiled rule ASTs by rule text to avoid redundant LLM calls.
   - Preserves strict JSON types, Unicode/Bangla strings (`contains_any`), empty condition/value lists, and `unknown.*` fallbacks.
4. **Feature & Ledger Engine (`features.py`, `engine.py`):**
   - Maintains per-session account balances, frozen account states, hourly `HOLD` capacity (`HOLD_CAPACITY_EXCEEDED`), and sliding time-window features (inclusive vs. exclusive of current event).
   - Handles `INTERNAL` transfer settlement, `ANALYST_VERDICT` (`LEGIT` release / `FRAUD` refund + `counterparty.confirmed_fraud`), and structured `FREEZE` actions (`{"type": "FREEZE", "account_id": "..."}`).

---

## API Endpoints

| Method | Endpoint  | Description                                                                                                         |
| :----- | :-------- | :------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/health` | Health check — returns `{"status": "ok"}` (`200 OK`).                                                               |
| `POST` | `/decide` | Processes a session lifecycle, rule update, analyst verdict, or transaction event and returns the decision payload. |

---

## Environment Variables

| Variable             | Required | Default                 | Description                                           |
| :------------------- | :------- | :---------------------- | :---------------------------------------------------- |
| `GEMINI_API_KEY`     | Yes      | —                       | Primary Google Gemini API key (`x-goog-api-key`).     |
| `GEMINI_API_KEYS`    | No       | —                       | Comma-separated Gemini keys for round-robin rotation. |
| `GEMINI_MODEL`       | No       | `gemini-3.5-flash-lite` | Primary Gemini model for rule compilation.            |
| `OPENROUTER_API_KEY` | No       | —                       | Optional secondary fallback provider key.             |

---

## Local Setup & Running

```bash
# 1. Clone and checkout branch
git clone [https://github.com/Shakil-Ahmmed-Dev/ruet-hackathon-2k27.git](https://github.com/Shakil-Ahmmed-Dev/ruet-hackathon-2k27.git)
cd ruet-hackathon-2k27
git checkout safin-fastapi

# 2. Create virtual environment and install dependencies
python -m venv venv
# Windows:
venv\Scripts\activate
# Linux/macOS:
# source venv/bin/activate

pip install -r requirements.txt

# 3. Set API key and start server
export GEMINI_API_KEY="your_api_key_here"   # PowerShell: $env:GEMINI_API_KEY="your_api_key_here"
uvicorn main:app --host 0.0.0.0 --port 8000
```
